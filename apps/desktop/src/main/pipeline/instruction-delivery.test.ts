import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DegradeClient } from "@jevcode/jev-router";
import { openDb } from "@jevcode/storage";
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

describe("a queued follow-up, from the inbox to the agent", () => {
  it("runs once, is delivered in the inbox as soon as it runs, and is not run again when the session is shown again", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "jevcode-delivery-"));
    dirs.push(dir);
    vi.stubEnv("JEVCODE_CODEX_BIN", FAKE_CODEX);
    const db = openDb({ dbPath: path.join(dir, "delivery.db") });
    db.upsertRepository({ id: "repo_1", path: dir, gitRoot: dir });
    db.createSession({ id: "sess_1", repoId: "repo_1", prompt: "build it" });
    const waiting: string[][] = [];
    const emit: EmitFn = (channel, payload) => {
      if (channel === "agent:instructionState") waiting.push((payload as { pending: { id: string }[] }).pending.map((item) => item.id));
    };
    const runtime = new PipelineRuntime({ db, emit, evidence: false, jevClient: new DegradeClient(), log: () => {} });
    const router = new InstructionRouter({ db, emit, deliverer: new RuntimeInstructionDeliverer(runtime) });
    const prompts = () =>
      db.listAgentEvents("sess_1").flatMap((event) => (event.type === "agent_started" ? [event.prompt] : []));
    try {
      await runtime.startSession({
        sessionId: "sess_1", repoId: "repo_1", repoPath: dir, prompt: "build it", agentMode: "codex", model: "m", reasoningEffort: "low",
      });
      await router.admit("sess_1", { id: "i1", sessionId: "sess_1", mode: "queue", text: "add a changelog" });
      expect(waiting.at(-1)).toEqual(["i1"]);

      await vi.waitFor(() => expect(prompts()).toEqual(["build it", "add a changelog"]), { timeout: 10_000, interval: 20 });
      expect(db.getInstruction("sess_1", "i1")?.status).toBe("delivered");
      expect(waiting.at(-1)).toEqual([]);

      await router.reloadPending("sess_1");
      await vi.waitFor(() => expect(db.getSession("sess_1")?.state).toBe("completed"), { timeout: 10_000 });
      await runtime.resume("sess_1");
      expect(prompts()).toEqual(["build it", "add a changelog", "Continue the task."]);
      const asked = db.listAgentEvents("sess_1").filter((event) => event.type === "agent_message" && event.role === "user");
      expect(asked).toHaveLength(1);
    } finally {
      await runtime.stopSession("sess_1");
      db.close();
    }
  }, 30_000);
});
