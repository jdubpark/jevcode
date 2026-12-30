import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pty from "node-pty";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { NormalizedAgentEventSchema, type NormalizedAgentEvent } from "@jevcode/contracts";

import { CodexAdapter } from "./codex-adapter.js";

const FAKE_BIN = fileURLToPath(
  new URL("../test/fixtures/fake-codex.cjs", import.meta.url),
);

let fakeCwd = "";

const openAdapters: CodexAdapter[] = [];

function createAdapter(): CodexAdapter {
  const adapter = new CodexAdapter({ binPath: FAKE_BIN });
  openAdapters.push(adapter);
  return adapter;
}

function collect(
  adapter: CodexAdapter,
): { events: NormalizedAgentEvent[]; exited: Promise<number> } {
  const events: NormalizedAgentEvent[] = [];
  adapter.onEvent((e) => {
    NormalizedAgentEventSchema.parse(e);
    events.push(e);
  });
  const exited = new Promise<number>((resolve) => {
    adapter.onExit((code) => resolve(code));
  });
  return { events, exited };
}

async function waitFor(
  condition: () => boolean,
  timeoutMs = 5000,
  label = "condition",
): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const sessionInput = () => ({
  repoPath: fakeCwd,
  cwd: fakeCwd,
  prompt: "add a function",
  env: {},
});

type AgentMessageEvent = Extract<NormalizedAgentEvent, { type: "agent_message" }>;

const resumeEvents = (events: NormalizedAgentEvent[]): AgentMessageEvent[] =>
  events.filter(
    (e): e is AgentMessageEvent =>
      e.type === "agent_message" &&
      e.text.startsWith("resumed thread fake-thread-123"),
  );

beforeAll(() => {
  fakeCwd = mkdtempSync(join(tmpdir(), "jevcode-codex-delivery-test-"));
});

afterEach(() => {
  for (const adapter of openAdapters.splice(0)) {
    void adapter.stop();
  }
});

describe("CodexAdapter instruction delivery semantics", () => {
  it("steer mode runs immediately via a resume relaunch", async () => {
    const adapter = createAdapter();
    const { events, exited } = collect(adapter);
    const session = await adapter.startSession(sessionInput());
    await exited;
    await waitFor(() => adapter.getThreadId() === "fake-thread-123", 5000, "thread id");

    const status = await adapter.sendInstruction({
      id: "steer-1",
      sessionId: session.sessionId,
      text: "stop using axios and use fetch",
      mode: "steer",
    });

    expect(status).toBe("queued");
    await waitFor(
      () => resumeEvents(events).some((e) => e.text.includes("stop using axios and use fetch")),
      5000,
      "steer delivered via resume",
    );
    expect(adapter.getThreadId()).toBe("fake-thread-123");
    expect(adapter.pendingInstructions()).toEqual([]);
  });

  it("steer mode terminates a running turn and relaunches with the instruction", async () => {
    const adapter = createAdapter();
    const { events } = collect(adapter);
    const session = await adapter.startSession(sessionInput());

    const status = await adapter.sendInstruction({
      id: "steer-2",
      sessionId: session.sessionId,
      text: "change course now",
      mode: "steer",
    });

    expect(status).toBe("queued");
    await waitFor(
      () => resumeEvents(events).some((e) => e.text.includes("change course now")),
      5000,
      "steer relaunch while running",
    );
    expect(events.filter((e) => e.type === "agent_started").length).toBeGreaterThanOrEqual(2);
    expect(events.some((e) => e.type === "agent_failed")).toBe(false);
  });

  it("queue mode holds the instruction and delivers one after completion", async () => {
    const adapter = createAdapter();
    const { events, exited } = collect(adapter);
    const session = await adapter.startSession(sessionInput());

    const status = await adapter.sendInstruction({
      id: "q-1",
      sessionId: session.sessionId,
      text: "add a divide function",
      mode: "queue",
    });

    expect(status).toBe("queued");
    expect(adapter.pendingInstructions().map((i) => i.id)).toEqual(["q-1"]);

    await exited;
    await waitFor(
      () => resumeEvents(events).some((e) => e.text.includes("add a divide function")),
      5000,
      "queued instruction delivered after agent_completed",
    );
    await waitFor(() => adapter.pendingInstructions().length === 0, 5000, "queue drained");
  });

  it("caps auto-relaunches after a completion at one, leaving the rest queued", async () => {
    const adapter = createAdapter();
    const { events } = collect(adapter);
    const session = await adapter.startSession(sessionInput());

    await adapter.sendInstruction({ id: "q-a", sessionId: session.sessionId, text: "one", mode: "queue" });
    await adapter.sendInstruction({ id: "q-b", sessionId: session.sessionId, text: "two", mode: "queue" });

    await waitFor(
      () => events.filter((e) => e.type === "agent_completed").length >= 2,
      5000,
      "original turn plus one auto-relaunched turn completed",
    );

    expect(resumeEvents(events).length).toBe(1);
    expect(adapter.pendingInstructions().map((i) => i.id)).toEqual(["q-b"]);
    expect(events.filter((e) => e.type === "agent_started").length).toBe(2);
  });

  it("delivers one queued instruction per resume() call", async () => {
    const adapter = createAdapter();
    const { events, exited } = collect(adapter);
    const session = await adapter.startSession(sessionInput());

    await adapter.sendInstruction({ id: "q-c", sessionId: session.sessionId, text: "first extra", mode: "queue" });
    await adapter.sendInstruction({ id: "q-d", sessionId: session.sessionId, text: "second extra", mode: "queue" });

    await exited;
    await waitFor(() => resumeEvents(events).length === 1, 5000, "auto-relay of first queued");

    await adapter.resume();
    await waitFor(() => resumeEvents(events).length === 2, 5000, "resume() delivers next queued");
    expect(resumeEvents(events)[1]?.text).toContain("second extra");
    expect(adapter.pendingInstructions()).toEqual([]);
  });

  it("keeps queued instructions when interrupted", async () => {
    const adapter = createAdapter();
    const { events } = collect(adapter);
    const session = await adapter.startSession(sessionInput());

    await adapter.sendInstruction({ id: "q-keep", sessionId: session.sessionId, text: "survive the interrupt", mode: "queue" });
    await adapter.interrupt();
    await waitFor(
      () => events.some((e) => e.type === "agent_interrupted"),
      5000,
      "agent_interrupted after interrupt",
    );
    expect(adapter.getState()).toBe("paused");
    expect(events.some((e) => e.type === "agent_failed")).toBe(false);

    expect(adapter.pendingInstructions().map((i) => i.id)).toEqual(["q-keep"]);
  });

  it("returns declined when no process and no thread id can accept the instruction", async () => {
    const adapter = new CodexAdapter({ binPath: FAKE_BIN });
    openAdapters.push(adapter);
    expect(
      await adapter.sendInstruction({ id: "dead-1", sessionId: "", text: "hi", mode: "queue" }),
    ).toBe("declined");
    expect(
      await adapter.sendInstruction({ id: "dead-2", sessionId: "", text: "hi", mode: "steer" }),
    ).toBe("declined");
  });

  it("is idempotent for a duplicate queued instruction id", async () => {
    const adapter = createAdapter();
    const { events, exited } = collect(adapter);
    const session = await adapter.startSession(sessionInput());

    expect(
      await adapter.sendInstruction({ id: "dup-1", sessionId: session.sessionId, text: "original", mode: "queue" }),
    ).toBe("queued");
    expect(
      await adapter.sendInstruction({ id: "dup-1", sessionId: session.sessionId, text: "retry", mode: "queue" }),
    ).toBe("queued");

    expect(adapter.pendingInstructions().map((i) => i.text)).toEqual(["original"]);

    await exited;
    await waitFor(
      () => resumeEvents(events).some((e) => e.text.includes("original")),
      5000,
      "original text delivered once",
    );
    expect(resumeEvents(events).filter((e) => e.text.includes("original")).length).toBe(1);
  });

  it("runs a queued instruction once when it is offered again after it was delivered", async () => {
    const adapter = createAdapter();
    const { events, exited } = collect(adapter);
    const session = await adapter.startSession(sessionInput());
    const offer = () =>
      adapter.sendInstruction({ id: "again-1", sessionId: session.sessionId, text: "add a changelog", mode: "queue" });

    expect(await offer()).toBe("queued");
    expect(await offer()).toBe("queued");
    await exited;
    await waitFor(() => resumeEvents(events).length === 1, 5000, "relayed");

    expect(await offer()).toBe("delivered");
    expect(adapter.pendingInstructions()).toEqual([]);
    expect(events.filter((e) => e.type === "agent_message" && e.role === "user").length).toBe(1);
  });

  it("claims an instruction before the process that runs it starts, and skips one that is no longer to run", async () => {
    const log: string[] = [];
    const adapter = new CodexAdapter({
      binPath: FAKE_BIN,
      delivery: {
        waiting: () => [],
        claim: (id) => {
          log.push(`claim ${id}`);
          return id !== "cancelled";
        },
        delivered: (id) => void log.push(`delivered ${id}`),
        release: (id) => void log.push(`release ${id}`),
        unknown: (id) => void log.push(`unknown ${id}`),
      },
    });
    openAdapters.push(adapter);
    const { events } = collect(adapter);
    adapter.onEvent((e) => {
      if (e.type === "agent_started") log.push(`start ${e.prompt}`);
    });
    const session = await adapter.startSession(sessionInput());
    await adapter.sendInstruction({ id: "cancelled", sessionId: session.sessionId, text: "never", mode: "queue" });
    await adapter.sendInstruction({ id: "kept", sessionId: session.sessionId, text: "do it", mode: "queue" });
    await waitFor(() => resumeEvents(events).length === 1, 5000, "relayed");

    expect(log).toEqual(["start add a function", "claim cancelled", "claim kept", "start do it", "delivered kept"]);
    expect(
      await adapter.sendInstruction({ id: "cancelled", sessionId: session.sessionId, text: "never", mode: "steer" }),
    ).toBe("declined");
    expect(adapter.pendingInstructions()).toEqual([]);
  });

  it("resume() runs the queued instruction when the finished process has not exited yet", async () => {
    const adapter = createAdapter();
    const { events } = collect(adapter);
    const session = await adapter.startSession(sessionInput());
    // The fake reports completion 600 ms before it exits.
    await waitFor(() => events.some((e) => e.type === "agent_completed"), 5000, "first turn completed");

    await adapter.sendInstruction({ id: "late-1", sessionId: session.sessionId, text: "one more thing", mode: "queue" });
    await adapter.resume();

    await waitFor(
      () => resumeEvents(events).some((e) => e.text.includes("one more thing")),
      5000,
      "follow-up runs",
    );
    expect(adapter.pendingInstructions()).toEqual([]);
  });

  it("cancels a pending queued instruction", async () => {
    const adapter = createAdapter();
    const { exited } = collect(adapter);
    const session = await adapter.startSession(sessionInput());

    await adapter.sendInstruction({ id: "q-cancel", sessionId: session.sessionId, text: "never mind", mode: "queue" });
    expect(adapter.pendingInstructions().length).toBe(1);
    expect(adapter.cancelInstruction("q-cancel")).toBe(true);
    expect(adapter.cancelInstruction("q-cancel")).toBe(false);
    expect(adapter.pendingInstructions()).toEqual([]);

    await exited;
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(adapter.pendingInstructions()).toEqual([]);
  });

  it("queues a decision without instruction as a plain decline", async () => {
    const adapter = createAdapter();
    const { events, exited } = collect(adapter);
    const session = await adapter.startSession(sessionInput());

    await adapter.sendDecision({
      decisionId: "d-decline",
      decision: { policy: "fail_open" },
      evidence: ["rate_limit_design"],
    });

    const pending = adapter.pendingInstructions();
    expect(pending.map((i) => i.id)).toEqual(["decision:d-decline"]);
    expect(pending[0]?.mode).toBe("queue");
    expect(pending[0]?.text).toContain("declined: developer declined without further instruction");

    await exited;
    await waitFor(
      () =>
        resumeEvents(events).some((e) => e.text.includes("declined: developer declined")),
      5000,
      "declined decision delivered after completion",
    );
    expect(session.sessionId).toBeTruthy();
  });
});

describe("an instruction whose process ends before Codex reports the turn", () => {
  /** A finished session whose next process behaves as `resume` says, with a log of what the inbox is told. */
  async function finishedSession(resume: "fail" | "quit" | "hold" | undefined) {
    const env: Record<string, string> = resume === undefined ? {} : { FAKE_CODEX_RESUME: resume };
    const log: string[] = [];
    const taken = new Set<string>();
    const adapter = new CodexAdapter({
      binPath: FAKE_BIN,
      env,
      delivery: {
        waiting: () => [],
        claim: (id) => {
          log.push(`claim ${id}`);
          if (taken.has(id)) return false;
          taken.add(id);
          return true;
        },
        delivered: (id) => void log.push(`delivered ${id}`),
        release: (id) => {
          taken.delete(id);
          log.push(`release ${id}`);
        },
        unknown: (id) => void log.push(`unknown ${id}`),
      },
    });
    openAdapters.push(adapter);
    const { events, exited } = collect(adapter);
    const session = await adapter.startSession(sessionInput());
    await exited;
    const offer = (id: string, mode: "queue" | "steer") =>
      adapter.sendInstruction({ id, sessionId: session.sessionId, text: `text of ${id}`, mode });
    return { adapter, env, events, log, offer };
  }

  it.each(["queue", "steer"] as const)("waits again after Codex failed by itself, and the next resume runs it once (%s)", async (mode) => {
    const { adapter, env, events, log, offer } = await finishedSession("fail");
    await offer("i1", mode);
    if (mode === "queue") await adapter.resume();
    await waitFor(() => events.some((e) => e.type === "agent_failed"), 5000, "the process failed");
    expect(log).toEqual(["claim i1", "release i1"]);
    expect(adapter.pendingInstructions().map((i) => i.id)).toEqual(["i1"]);

    delete env.FAKE_CODEX_RESUME;
    // Offered again, as a session that is shown again does: it waits for the resume and starts nothing.
    expect(await offer("i1", mode)).toBe("queued");
    await adapter.resume();
    await waitFor(() => resumeEvents(events).length === 1, 5000, "the instruction ran");
    expect(resumeEvents(events)[0]?.text).toContain("text of i1");
    expect(log).toEqual(["claim i1", "release i1", "claim i1", "delivered i1"]);
    expect(adapter.pendingInstructions()).toEqual([]);
  });

  it.each(["quit", "hold"] as const)("may have run when nothing says that it did not (%s)", async (resume) => {
    const { adapter, log, offer } = await finishedSession(resume);
    expect(await offer("i1", "steer")).toBe("queued");
    expect(log).toEqual(["claim i1"]);
    if (resume === "hold") await adapter.stop();
    await waitFor(() => log.length === 2, 5000, "the instruction is settled");
    expect(log).toEqual(["claim i1", "unknown i1"]);
    expect(adapter.pendingInstructions()).toEqual([]);
  });

  it("waits again when no process could be created, and the session can still be resumed", async () => {
    const { adapter, events, log, offer } = await finishedSession(undefined);
    await offer("i1", "queue");
    const spawn = vi.spyOn(pty, "spawn").mockImplementationOnce(() => {
      throw new Error("forkpty(3) failed.");
    });
    try {
      await expect(adapter.resume()).rejects.toThrow("forkpty");
    } finally {
      spawn.mockRestore();
    }
    expect(log).toEqual(["claim i1", "release i1"]);
    await adapter.resume();
    await waitFor(() => resumeEvents(events).length === 1, 5000, "the instruction ran");
    expect(log).toEqual(["claim i1", "release i1", "claim i1", "delivered i1"]);
  });
});

it("records no start when the first process could not be created", async () => {
  const adapter = createAdapter();
  const { events } = collect(adapter);
  const spawn = vi.spyOn(pty, "spawn").mockImplementationOnce(() => {
    throw new Error("forkpty(3) failed.");
  });
  try {
    await expect(adapter.startSession(sessionInput())).rejects.toThrow("forkpty");
  } finally {
    spawn.mockRestore();
  }
  expect(events).toEqual([]);
});
