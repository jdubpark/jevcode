import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { MainToRendererChannels } from "@jevcode/contracts";
import { openDb } from "@jevcode/storage";
import type { JevcodeDb } from "@jevcode/storage";
import { afterEach, describe, expect, it } from "vitest";

import type { MockAgentScript } from "./mock-agent-adapter.js";
import { PipelineRuntime } from "./pipeline-runtime.js";
import type { EmitFn } from "./types.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createTempDb(): JevcodeDb {
  const dir = mkdtempSync(path.join(os.tmpdir(), "jevcode-budget-"));
  tempDirs.push(dir);
  const db = openDb({ dbPath: path.join(dir, "budget.db") });
  db.upsertRepository({ id: "repo_b", path: "/work/b", gitRoot: "/work/b" });
  db.createSession({ id: "sess_budget", repoId: "repo_b" });
  return db;
}

interface Collected {
  channels: Map<string, unknown[]>;
  terminal: string[];
}

function collectEmit(): { emit: EmitFn; collected: Collected } {
  const collected: Collected = { channels: new Map(), terminal: [] };
  const emit: EmitFn = (channel, payload) => {
    const list = collected.channels.get(channel) ?? [];
    list.push(payload);
    collected.channels.set(channel, list);
  };
  return { emit, collected };
}

const SESSION = "sess_budget";

/** A mock session that runs the given script entries and then idles; evidence collection is off. */
async function startMockSession(
  db: JevcodeDb,
  emit: EmitFn,
  entries: MockAgentScript["entries"] = [],
): Promise<PipelineRuntime> {
  const runtime = new PipelineRuntime({ db, emit, evidence: false, log: () => {}, terminal: { ensure: () => {} } });
  await runtime.startSession({
    sessionId: SESSION,
    repoId: "repo_b",
    repoPath: "/work/b",
    prompt: "keep running",
    agentMode: "mock",
    mockScript: { sessionId: SESSION, repoPath: "/work/b", cwd: "/work/b", prompt: "keep running", entries },
  });
  return runtime;
}

const ts = (): string => new Date().toISOString();

describe("session state follows the agent's turns", () => {
  it("is running during the first turn and again when a queued message starts a turn after completion", async () => {
    const db = createTempDb();
    const { emit } = collectEmit();
    const runtime = await startMockSession(db, emit);

    // First turn: the agent has started, so the session is not "starting" any more.
    expect(db.getSession(SESSION)?.state).toBe("running");

    runtime.ingestRecord(SESSION, { type: "agent_completed", sessionId: SESSION, ts: ts() });
    expect(db.getSession(SESSION)).toMatchObject({ state: "completed", executionClaimTs: null });
    expect(db.getSession(SESSION)?.endedAt).not.toBeNull();

    // The adapter relays a queued message by launching the agent again, without a resume() call.
    runtime.ingestRecord(SESSION, { type: "agent_started", sessionId: SESSION, prompt: "queued follow-up", ts: ts() });
    const relayed = db.getSession(SESSION);
    expect(relayed).toMatchObject({ state: "running", endedAt: null });
    // The claim is held again, so a crash in this turn is swept at the next boot.
    expect(relayed?.executionClaimTs).not.toBeNull();

    await runtime.stopSession(SESSION);
    db.close();
  });
});

describe("resume budget", () => {
  it("does not count follow-ups after completed turns", async () => {
    const db = createTempDb();
    const { emit } = collectEmit();
    const runtime = await startMockSession(db, emit);

    runtime.ingestRecord(SESSION, { type: "agent_completed", sessionId: SESSION, ts: ts() });
    for (let followUp = 1; followUp <= 4; followUp += 1) {
      await runtime.resume(SESSION);
      expect(db.getSession(SESSION)?.state).toBe("running");
      runtime.ingestRecord(SESSION, { type: "agent_completed", sessionId: SESSION, ts: ts() });
      expect(db.getSession(SESSION)?.state).toBe("completed");
    }
    expect(db.getResumeAttempts(SESSION)).toBe(0);
    expect(runtime.isResumable(SESSION)).toBe(true);

    await runtime.stopSession(SESSION);
    db.close();
  });

  it("sends the completion review again when a follow-up turn changed it", async () => {
    const db = createTempDb();
    const { emit, collected } = collectEmit();
    const runtime = await startMockSession(db, emit);
    const reviews = (): { spec: { elements: Record<string, { type: string }> } }[] =>
      ((collected.channels.get(MainToRendererChannels.uiSpec) ?? []) as { surfaceId: string }[]).filter(
        (payload) => payload.surfaceId === "completion",
      ) as never;
    const completeTurn = async (): Promise<void> => {
      runtime.ingestRecord(SESSION, { type: "agent_completed", sessionId: SESSION, ts: ts() });
      await runtime.syncAll();
    };

    await completeTurn();
    expect(reviews()).toHaveLength(1);

    // The follow-up turn leaves an open question, which the final review lists.
    await runtime.resume(SESSION);
    runtime.ingestRecord(SESSION, {
      id: "dec_followup",
      sessionId: SESSION,
      title: "Keep the old endpoint?",
      context: "",
      severity: "optional",
      options: [{ id: "keep", label: "Keep", description: "" }],
      affectedChangeUnits: [],
      evidence: [],
      status: "open",
    });
    await completeTurn();
    expect(reviews()).toHaveLength(2);
    expect(Object.values(reviews()[1]!.spec.elements).some((element) => element.type === "Decision")).toBe(true);

    // A turn that changes nothing sends no duplicate.
    await runtime.resume(SESSION);
    await completeTurn();
    expect(reviews()).toHaveLength(2);

    await runtime.stopSession(SESSION);
    db.close();
  });

  it("does not count Resume after the user's own Pause", async () => {
    const db = createTempDb();
    const { emit } = collectEmit();
    const runtime = await startMockSession(db, emit);

    for (let i = 0; i < 4; i += 1) {
      await runtime.interrupt(SESSION);
      expect(db.getSession(SESSION)?.state).toBe("paused");
      await runtime.resume(SESSION);
      expect(db.getSession(SESSION)?.state).toBe("running");
    }
    expect(db.getResumeAttempts(SESSION)).toBe(0);

    await runtime.stopSession(SESSION);
    db.close();
  });

  it("counts resumes after failures and stops offering Continue before the one that would exhaust it", async () => {
    const db = createTempDb();
    const { emit } = collectEmit();
    const runtime = await startMockSession(db, emit);
    const fail = (): void => {
      runtime.ingestRecord(SESSION, { type: "agent_failed", sessionId: SESSION, error: "boom", ts: ts() });
    };

    fail();
    expect(runtime.isResumable(SESSION)).toBe(true);
    await runtime.resume(SESSION);
    fail();
    expect(runtime.isResumable(SESSION)).toBe(true);
    await runtime.resume(SESSION);
    expect(db.getSession(SESSION)?.state).toBe("running");
    expect(db.getResumeAttempts(SESSION)).toBe(2);

    // A third failure in a row: the next resume would end the session, so it is not offered.
    fail();
    expect(runtime.isResumable(SESSION)).toBe(false);

    await runtime.stopSession(SESSION);
    db.close();
  });

  it("starts the budget over once a turn completes", async () => {
    const db = createTempDb();
    const { emit } = collectEmit();
    const runtime = await startMockSession(db, emit);

    runtime.ingestRecord(SESSION, { type: "agent_failed", sessionId: SESSION, error: "boom", ts: ts() });
    await runtime.resume(SESSION);
    expect(db.getResumeAttempts(SESSION)).toBe(1);
    runtime.ingestRecord(SESSION, { type: "agent_completed", sessionId: SESSION, ts: ts() });
    expect(db.getResumeAttempts(SESSION)).toBe(0);

    await runtime.stopSession(SESSION);
    db.close();
  });

  it("increments resume_attempts and fails the session on the third resume", async () => {
    const db = createTempDb();
    const { emit, collected } = collectEmit();
    const sink = {
      ensure: () => {},
      data: (_sessionId: string, data: string) => {
        collected.terminal.push(data);
      },
    };
    const runtime = new PipelineRuntime({
      db,
      emit,
      evidence: false,
      log: () => {},
      terminal: sink,
    });

    const sessionId = "sess_budget";
    await runtime.startSession({
      sessionId,
      repoId: "repo_b",
      repoPath: "/work/b",
      prompt: "keep running",
      agentMode: "mock",
      mockScript: {
        sessionId,
        repoPath: "/work/b",
        cwd: "/work/b",
        prompt: "keep running",
        entries: [],
      },
    });

    // The claim is set on start.
    expect(db.getSession(sessionId)?.executionClaimTs).not.toBeNull();

    await runtime.resume(sessionId);
    expect(db.getResumeAttempts(sessionId)).toBe(1);
    expect(db.getSession(sessionId)?.state).toBe("running");

    await runtime.resume(sessionId);
    expect(db.getResumeAttempts(sessionId)).toBe(2);
    expect(db.getSession(sessionId)?.state).toBe("running");

    await runtime.resume(sessionId);
    expect(db.getResumeAttempts(sessionId)).toBe(3);
    expect(db.getSession(sessionId)?.state).toBe("failed");
    expect(db.getSession(sessionId)?.executionClaimTs).toBeNull();

    const agentEvents = (collected.channels.get(MainToRendererChannels.agentEvent) ??
      []) as { type: string; error?: string; sessionId: string }[];
    const failed = agentEvents.filter((event) => event.type === "agent_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.error).toBe("resume budget exhausted");
    expect(failed[0]?.sessionId).toBe(sessionId);

    const agentStates = (collected.channels.get(MainToRendererChannels.agentState) ??
      []) as { state: string }[];
    expect(agentStates.at(-1)?.state).toBe("failed");

    // The failure is a trace row and an agent:event; the user's shell stays untouched (spec E7).
    expect(collected.terminal).toEqual([]);

    // The failure is in the event log, not only on the renderer channel.
    const stored = db
      .listAgentEvents(sessionId)
      .filter((event) => event.type === "agent_failed");
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ error: "resume budget exhausted", sessionId });

    db.close();
  });
});
