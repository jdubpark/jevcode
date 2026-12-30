import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DegradeClient } from "@jevcode/jev-router";
import { openDb } from "@jevcode/storage";
import pty from "node-pty";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InstructionRouter } from "./instruction-router.js";
import { PipelineRuntime } from "./pipeline-runtime.js";
import { RuntimeInstructionDeliverer } from "./runtime-instruction-deliverer.js";
import type { EmitFn } from "./types.js";

/** Completes each turn after 300 ms and exits after 900 ms. */
const FAKE_CODEX = fileURLToPath(new URL("../../../../../packages/agent-codex/test/fixtures/fake-codex.cjs", import.meta.url));

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A session on the fake Codex, with its inbox and what the window is told about it. */
function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "jevcode-delivery-"));
  dirs.push(dir);
  vi.stubEnv("JEVCODE_CODEX_BIN", FAKE_CODEX);
  const db = openDb({ dbPath: path.join(dir, "delivery.db") });
  db.upsertRepository({ id: "repo_1", path: dir, gitRoot: dir });
  db.createSession({ id: "sess_1", repoId: "repo_1", prompt: "build it" });
  const waiting: { id: string; mayHaveRun?: boolean }[][] = [];
  const resumable: boolean[] = [];
  const emit: EmitFn = (channel, payload) => {
    if (channel === "session:state") resumable.push((payload as { resumable: boolean }).resumable);
    if (channel === "agent:instructionState") waiting.push((payload as { pending: { id: string; mayHaveRun?: boolean }[] }).pending);
  };
  const runtime = new PipelineRuntime({ db, emit, evidence: false, jevClient: new DegradeClient(), log: () => {} });
  const router = new InstructionRouter({ db, emit, deliverer: new RuntimeInstructionDeliverer(runtime) });
  return {
    db,
    runtime,
    router,
    waiting: () => waiting.at(-1)?.map((item) => (item.mayHaveRun === true ? `${item.id}?` : item.id)),
    resumable: () => resumable.at(-1),
    prompts: () => db.listAgentEvents("sess_1").flatMap((event) => (event.type === "agent_started" ? [event.prompt] : [])),
    start: () =>
      runtime.startSession({
        sessionId: "sess_1", repoId: "repo_1", repoPath: dir, prompt: "build it", agentMode: "codex", model: "m", reasoningEffort: "low",
      }),
    state: (state: string) => vi.waitFor(() => expect(db.getSession("sess_1")?.state).toBe(state), { timeout: 10_000, interval: 20 }),
  };
}

describe("a queued follow-up, from the inbox to the agent", () => {
  it("runs once, is delivered in the inbox once its turn started, and is not run again when the session is shown again", async () => {
    const { db, runtime, router, waiting, prompts, start, state } = setup();
    try {
      await start();
      await router.admit("sess_1", { id: "i1", sessionId: "sess_1", mode: "queue", text: "add a changelog" });
      expect(waiting()).toEqual(["i1"]);

      await vi.waitFor(() => expect(db.getInstruction("sess_1", "i1")?.status).toBe("delivered"), { timeout: 10_000, interval: 20 });
      expect(prompts()).toEqual(["build it", "add a changelog"]);
      expect(waiting()).toEqual([]);

      await router.reloadPending("sess_1");
      await state("completed");
      await runtime.resume("sess_1");
      expect(prompts()).toEqual(["build it", "add a changelog", "Continue the task."]);
      const asked = db.listAgentEvents("sess_1").filter((event) => event.type === "agent_message" && event.role === "user");
      expect(asked).toHaveLength(1);
    } finally {
      await runtime.stopSession("sess_1");
      db.close();
    }
  }, 30_000);

  it("waits again when Codex fails before the turn, and the next Continue runs it", async () => {
    const { db, runtime, router, waiting, prompts, start, state } = setup();
    try {
      await start();
      await state("completed");
      vi.stubEnv("FAKE_CODEX_RESUME", "fail");
      await router.admit("sess_1", { id: "i1", sessionId: "sess_1", mode: "queue", text: "add a changelog" });
      await runtime.resume("sess_1");
      expect(waiting()).toEqual([]);
      await state("failed");
      expect(waiting()).toEqual(["i1"]);
      expect(db.getInstruction("sess_1", "i1")?.status).toBe("pending");

      vi.stubEnv("FAKE_CODEX_RESUME", undefined);
      // Showing the session again starts nothing.
      await router.reloadPending("sess_1");
      expect(prompts()).toEqual(["build it", "add a changelog"]);
      await runtime.resume("sess_1");
      await vi.waitFor(() => expect(db.getInstruction("sess_1", "i1")?.status).toBe("delivered"), { timeout: 10_000, interval: 20 });
      expect(prompts()).toEqual(["build it", "add a changelog", "add a changelog"]);
      expect(waiting()).toEqual([]);
    } finally {
      await runtime.stopSession("sess_1");
      db.close();
    }
  }, 30_000);

  it("may have run when the agent is stopped before Codex reports the turn", async () => {
    const { db, runtime, router, waiting, start, state } = setup();
    try {
      await start();
      await state("completed");
      vi.stubEnv("FAKE_CODEX_RESUME", "hold");
      await router.admit("sess_1", { id: "i1", sessionId: "sess_1", mode: "steer", text: "add a changelog" });
      expect(waiting()).toEqual([]);
      await runtime.stopSession("sess_1", { teardown: false });
      expect(waiting()).toEqual(["i1?"]);
      vi.stubEnv("FAKE_CODEX_RESUME", undefined);
      await runtime.resume("sess_1");
      expect(db.getInstruction("sess_1", "i1")?.status).toBe("launching");
      expect(waiting()).toEqual(["i1?"]);
    } finally {
      await runtime.stopSession("sess_1");
      db.close();
    }
  }, 30_000);

  it("Continue runs the oldest waiting instruction, also one that the agent never took, and the plain sentence only when none waits", async () => {
    const { db, runtime, router, waiting, prompts, start, state } = setup();
    const delivered = (id: string) => vi.waitFor(() => expect(db.getInstruction("sess_1", id)?.status).toBe("delivered"), { timeout: 10_000, interval: 20 });
    try {
      await start();
      await state("completed");
      // What a steer leaves behind when Codex took too long to report its thread.
      db.upsertInstruction({ sessionId: "sess_1", instructionId: "old", mode: "steer", text: "use fetch" });
      await router.admit("sess_1", { id: "new", sessionId: "sess_1", mode: "queue", text: "add a changelog" });
      await runtime.resume("sess_1");
      expect(prompts()).toEqual(["build it", "use fetch"]);
      expect(waiting()).toEqual(["new"]);
      await delivered("old");
      await delivered("new");
      await state("completed");
      await runtime.resume("sess_1");
      expect(prompts()).toEqual(["build it", "use fetch", "add a changelog", "Continue the task."]);
      const asked = db.listAgentEvents("sess_1").flatMap((event) => (event.type === "agent_message" && event.role === "user" ? [event.text] : []));
      expect(asked.sort()).toEqual(["add a changelog", "use fetch"]);
    } finally {
      await runtime.stopSession("sess_1");
      db.close();
    }
  }, 30_000);

  it("keeps the second of two quick steers as the one being started, so it cannot be cancelled", async () => {
    const { db, runtime, router, waiting, start, state } = setup();
    try {
      await start();
      await state("completed");
      vi.stubEnv("FAKE_CODEX_RESUME", "hold");
      await router.admit("sess_1", { id: "a", sessionId: "sess_1", mode: "steer", text: "use fetch" });
      await router.admit("sess_1", { id: "b", sessionId: "sess_1", mode: "steer", text: "use axios" });
      expect(waiting()).toEqual(["a?"]);
      await router.cancelInstruction("sess_1", "b");
      expect(db.getInstruction("sess_1", "b")?.status).toBe("launching");
    } finally {
      await runtime.stopSession("sess_1");
      db.close();
    }
  }, 30_000);
});

it("is not offered for Continue, and uses no attempt, when Codex ended before it named a thread", async () => {
  const { db, runtime, router, waiting, prompts, resumable, start, state } = setup();
  try {
    vi.stubEnv("FAKE_CODEX_START", "fail");
    await start();
    expect(runtime.isResumable("sess_1")).toBe(true);
    // Sent before anyone could know. It is not lost: the window shows it as not sent.
    await router.admit("sess_1", { id: "i1", sessionId: "sess_1", mode: "queue", text: "add a changelog" });
    await state("failed");
    expect(runtime.isResumable("sess_1")).toBe(false);
    expect(resumable()).toBe(false);
    await expect(runtime.resume("sess_1")).rejects.toMatchObject({ code: "SESSION_NOT_RUNNING" });
    expect(db.getResumeAttempts("sess_1")).toBe(0);
    expect(db.getSession("sess_1")?.state).toBe("failed");
    expect(waiting()).toEqual(["i1"]);
    expect(prompts()).toEqual(["build it"]);
  } finally {
    await runtime.stopSession("sess_1");
    db.close();
  }
}, 30_000);

it("Pause waits for Codex to stop, and Resume then runs what waits", async () => {
  const { db, runtime, router, prompts, start, state } = setup();
  try {
    await start();
    await router.admit("sess_1", { id: "i1", sessionId: "sess_1", mode: "queue", text: "add a changelog" });
    await runtime.interrupt("sess_1");
    // Codex is still running: it has only been asked to stop.
    expect(db.getSession("sess_1")?.state).toBe("running");
    await state("paused");
    expect(db.listAgentEvents("sess_1").at(-1)).toMatchObject({ type: "agent_interrupted", reason: "interrupt" });
    expect(db.getSession("sess_1")).toMatchObject({ endedAt: null });
    await runtime.resume("sess_1");
    expect(prompts()).toEqual(["build it", "add a changelog"]);
  } finally {
    await runtime.stopSession("sess_1");
    db.close();
  }
}, 30_000);

it("a first launch that fails records no turn, and the draft can be sent again", async () => {
  const { db, runtime, prompts, start, state } = setup();
  const spawn = vi.spyOn(pty, "spawn").mockImplementationOnce(() => {
    throw new Error("forkpty(3) failed.");
  });
  try {
    await expect(start()).rejects.toThrow();
    expect(prompts()).toEqual([]);
    expect(db.getSession("sess_1")).toMatchObject({ state: "starting", executionClaimTs: null, lastEventSeq: 0 });
    await start();
    await state("completed");
    expect(prompts()).toEqual(["build it"]);
  } finally {
    spawn.mockRestore();
    await runtime.stopSession("sess_1");
    db.close();
  }
}, 30_000);
