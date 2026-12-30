import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createFakeNarratorClient } from "@jevcode/jev-router";
import { openDb } from "@jevcode/storage";
import type { JevcodeDb } from "@jevcode/storage";
import { RendererToMainChannels } from "@jevcode/contracts";
import { ipcMain } from "electron";
import type { IpcMainInvokeEvent } from "electron";
import { describe, expect, it, vi } from "vitest";

import { deserializeIpcError } from "../shared/api.js";
import { registerIpcHandlers, setMainWindow } from "./ipc.js";
import type { IpcDeps } from "./ipc.js";
import type { ExplainerRegistry } from "./pipeline/explainer-stage.js";
import { InstructionRouter } from "./pipeline/instruction-router.js";
import { createNarratorCallLog } from "./pipeline/narrator-call-log.js";
import type { NarratorCallLog } from "./pipeline/narrator-call-log.js";
import { createNarratorSwitch } from "./pipeline/narrator-switch.js";
import type { NarratorSwitch } from "./pipeline/narrator-switch.js";
import type { PipelineRuntime } from "./pipeline/pipeline-runtime.js";
import type { NarratorCallRecord } from "../shared/narrator-log.js";
import { RendererToMainLocalChannels } from "../shared/local-channels.js";
import { EXPLAIN_WITH_MODEL_PREF_KEY } from "../shared/prefs.js";
import { createSecretsStore } from "./secrets/secrets-store.js";
import { createAppState } from "./state.js";
import type { AppState } from "./state.js";

/**
 * `ipc.ts` calls `ipcMain.handle` directly rather than taking an injectable
 * wrapper, so this module must be mocked to observe what registerIpcHandlers
 * wires up (mirrors the harness in trace-ipc.test.ts, which the real ipc.ts
 * handle wrapper is built to match).
 */
vi.mock("electron", () => ({
  BrowserWindow: class {},
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: { handle: vi.fn() },
}));

interface StubCall {
  method: string;
  args: unknown[];
}

/** Records every call made on the runtime without asserting a fixed method list (action-dispatcher.test.ts pattern). */
function stubRuntime(resumable = true): { runtime: PipelineRuntime; calls: StubCall[] } {
  const calls: StubCall[] = [];
  const target: Record<string, unknown> = {};
  const proxy = new Proxy(target, {
    get: (_target, prop: string) => {
      // Whether the runtime still holds the session's agent: a plain answer, not a recorded call.
      if (prop === "isResumable") return () => resumable;
      if (prop === "liveView") return () => ({ resumable });
      return (...args: unknown[]) => {
        calls.push({ method: prop, args });
        return Promise.resolve(true);
      };
    },
  });
  return { runtime: proxy as unknown as PipelineRuntime, calls };
}

function makeDeps(
  db: JevcodeDb,
  runtime: PipelineRuntime,
  state: AppState,
  senderKind: IpcDeps["senderKind"] = () => "main",
): IpcDeps {
  return {
    db,
    state,
    terminals: {} as unknown as IpcDeps["terminals"],
    runtime,
    instructionRouter: { open: () => [], reloadPending: async () => {} } as unknown as IpcDeps["instructionRouter"],
    requestRepoPath: async () => null,
    log: () => {},
    trace: {} as unknown as IpcDeps["trace"],
    senderKind,
    traceWindows: {} as unknown as IpcDeps["traceWindows"],
  };
}

const TRUSTED_EVENT = {
  senderFrame: { url: "file:///index.html" },
  sender: { id: 1 },
} as unknown as IpcMainInvokeEvent;

type Handler = (event: IpcMainInvokeEvent, raw: unknown) => unknown;

/** Registers the handlers and returns them keyed by channel name. */
function registerAndCapture(deps: IpcDeps): Map<string, Handler> {
  const handleMock = vi.mocked(ipcMain.handle);
  handleMock.mockClear();
  registerIpcHandlers(deps);
  const handlers = new Map<string, Handler>();
  for (const [channel, fn] of handleMock.mock.calls) {
    handlers.set(channel as string, fn as Handler);
  }
  return handlers;
}

function seedRepoAndSession(): { db: JevcodeDb; state: AppState } {
  const db = openDb({ dbPath: ":memory:" });
  const repo = db.upsertRepository({ id: "repo_a", path: "/a", gitRoot: "/a" });
  const session = db.createSession({ id: "sess_a", repoId: "repo_a", prompt: "demo", state: "running" });
  const state = createAppState();
  state.repo = repo;
  state.session = session;
  return { db, state };
}

/** The repository is open on its draft session: the task box. */
function seedDraft(): { db: JevcodeDb; state: AppState } {
  const seeded = seedRepoAndSession();
  seeded.state.session = seeded.db.createSession({ id: "sess_draft", repoId: "repo_a" });
  seeded.state.info = { gitRoot: "/a", branch: "main", baseCommit: "abc" };
  return seeded;
}

describe("session:stop / repo:close teardown wiring (D10 resumable stop)", () => {
  it("session:stop parks the session (teardown: false) so resume can relaunch it", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime, calls } = stubRuntime();
    const handlers = registerAndCapture(makeDeps(db, runtime, state));
    const stop = handlers.get(RendererToMainChannels.sessionStop);
    expect(stop).toBeDefined();

    await stop!(TRUSTED_EVENT, { sessionId: "sess_a" });

    const stopCall = calls.find((call) => call.method === "stopSession");
    expect(stopCall?.args).toEqual(["sess_a", { teardown: false }]);
    db.close();
  });

  it("repo:close stops every session of the repository", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime, calls } = stubRuntime();
    const handlers = registerAndCapture(makeDeps(db, runtime, state));
    const close = handlers.get(RendererToMainChannels.repoClose);
    expect(close).toBeDefined();

    await close!(TRUSTED_EVENT, { repoId: "repo_a" });

    expect(calls).toEqual([{ method: "stopRepoSessions", args: ["repo_a"] }]);
    db.close();
  });
});

describe("per-sender allowlist in the handle wrapper (spec 8.6)", () => {
  const AGENT_CHANNEL = RendererToMainChannels.agentInterrupt;

  function setup(kind: "trace" | "main" | "other") {
    const { db, state } = seedRepoAndSession();
    const { runtime, calls } = stubRuntime();
    const log = vi.fn();
    const trace = { rows: vi.fn(() => ({ rows: [], nextCursor: null })) };
    const deps = {
      ...makeDeps(db, runtime, state, () => kind),
      log,
      trace: trace as unknown as IpcDeps["trace"],
    };
    return { db, handlers: registerAndCapture(deps), calls, log, trace };
  }

  it.each(["trace", "other"] as const)(
    "rejects session:stop and an agent channel from a %s sender without calling the handler",
    async (kind) => {
      const { db, handlers, calls, log } = setup(kind);
      const stop = handlers.get(RendererToMainChannels.sessionStop)!;
      const agent = handlers.get(AGENT_CHANNEL);
      expect(agent).toBeDefined();

      await expect(stop(TRUSTED_EVENT, { sessionId: "sess_a" })).rejects.toMatchObject({
        code: "UNTRUSTED_SENDER",
      });
      await expect(agent!(TRUSTED_EVENT, { sessionId: "sess_a" })).rejects.toMatchObject({ code: "UNTRUSTED_SENDER" });

      expect(calls).toEqual([]);
      expect(log).toHaveBeenCalledTimes(2);
      db.close();
    },
  );

  it("lets a trace sender through on an allowlisted trace read", async () => {
    const { db, handlers, trace } = setup("trace");
    const rows = handlers.get("trace:rows")!;
    await rows(TRUSTED_EVENT, { sessionId: "sess_a" });
    expect(trace.rows).toHaveBeenCalledTimes(1);
    db.close();
  });

  it("passes the real sender id to trace:requestChanges so it is bound to that window's session", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime } = stubRuntime();
    const sendToRenderer = vi.fn();
    const traceWindows: IpcDeps["traceWindows"] = {
      windows: {
        sessionForSender: (id: number) => (id === 100 ? "sess_a" : undefined),
      } as unknown as IpcDeps["traceWindows"]["windows"],
      sessionExists: () => true,
      focusMainWindow: vi.fn(),
      sendToRenderer: sendToRenderer as unknown as IpcDeps["traceWindows"]["sendToRenderer"],
    };
    const deps = {
      ...makeDeps(db, runtime, state, (id) => (id === 100 ? "trace" : "main")),
      traceWindows,
    };
    const handler = registerAndCapture(deps).get("trace:requestChanges")!;
    const traceEvent = {
      senderFrame: { url: "file:///trace.html" },
      sender: { id: 100 },
    } as unknown as IpcMainInvokeEvent;

    await handler(traceEvent, { sessionId: "sess_a", selected: "step:1", text: "note" });
    expect(sendToRenderer).toHaveBeenCalledWith("composer:prefill", { sessionId: "sess_a", text: "note" });

    sendToRenderer.mockClear();
    await expect(
      handler(traceEvent, { sessionId: "sess_b", selected: "step:1", text: "note" }),
    ).rejects.toThrow(/UNTRUSTED_SENDER/);
    expect(sendToRenderer).not.toHaveBeenCalled();
    db.close();
  });
});

describe("explainWithModel preference (spec E15)", () => {
  it("defaults to on, persists an off switch and keeps it through other patches", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime } = stubRuntime();
    const handlers = registerAndCapture(makeDeps(db, runtime, state));
    const get = handlers.get("preferences:get")!;
    const set = handlers.get("preferences:set")!;

    await expect(get(TRUSTED_EVENT, {})).resolves.toMatchObject({ explainWithModel: true });
    await expect(set(TRUSTED_EVENT, { explainWithModel: false })).resolves.toMatchObject({
      model: "auto",
      explainWithModel: false,
    });
    expect(db.getPreference("explainer.withModel")).toBe(false);
    await expect(get(TRUSTED_EVENT, {})).resolves.toMatchObject({ explainWithModel: false });
    await expect(set(TRUSTED_EVENT, { model: "gpt-5.6-sol" })).resolves.toMatchObject({
      model: "gpt-5.6-sol",
      explainWithModel: false,
    });
    db.close();
  });
});

describe("explainer wiring (console-explainer M-6)", () => {
  function explainerSpy(): { registry: ExplainerRegistry; calls: string[] } {
    const calls: string[] = [];
    const registry: ExplainerRegistry = {
      repoOpened: (repoRoot) => void calls.push(`open ${repoRoot}`),
      repoClosed: (repoRoot) => void calls.push(`close ${repoRoot}`),
      sessionStarted: (repoRoot, sessionId) => void calls.push(`session ${repoRoot} ${sessionId}`),
      sessionSwitched: (repoRoot) => void calls.push(`switch ${repoRoot}`),
      filesChanged: () => {},
      rescan: (repoRoot) => void calls.push(`rescan ${repoRoot}`),
      setNarrator: () => {},
      get: () => undefined,
      dispose: () => {},
    };
    return { registry, calls };
  }

  /** A handler-body IpcError crosses IPC as a message; the renderer's api turns it back into a code. */
  const asRenderer = (call: unknown): Promise<unknown> =>
    Promise.resolve(call).catch((error: unknown) => {
      throw deserializeIpcError(error);
    });

  it("repo:close closes the open repo's explainer stage", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime } = stubRuntime();
    const { registry, calls } = explainerSpy();
    const handlers = registerAndCapture({ ...makeDeps(db, runtime, state), explainer: registry });
    await handlers.get(RendererToMainChannels.repoClose)!(TRUSTED_EVENT, { repoId: "repo_a" });
    expect(calls).toEqual(["close /a"]);
    db.close();
  });

  it("session:start tells the explainer which session started in which repo", async () => {
    const { db, state } = seedDraft();
    const { runtime } = stubRuntime();
    const { registry, calls } = explainerSpy();
    const handlers = registerAndCapture({ ...makeDeps(db, runtime, state), explainer: registry });
    await handlers.get(RendererToMainChannels.sessionStart)!(TRUSTED_EVENT, { repoId: "repo_a", sessionId: "sess_draft", prompt: "go" });
    expect(calls).toEqual(["session /a sess_draft"]);
    db.close();
  });

  it("session:switch tells the explainer the open repo's session changed (lane 07 fix I-2)", async () => {
    const { db, state } = seedRepoAndSession();
    db.createSession({ id: "sess_b", repoId: "repo_a", prompt: "other", state: "completed" });
    const { runtime } = stubRuntime();
    const { registry, calls } = explainerSpy();
    const handlers = registerAndCapture({ ...makeDeps(db, runtime, state), explainer: registry });
    await handlers.get(RendererToMainLocalChannels.sessionSwitch)!(TRUSTED_EVENT, { sessionId: "sess_b" });
    expect(state.session?.id).toBe("sess_b");
    expect(calls).toEqual(["switch /a"]);
    db.close();
  });

  it("session:switch sends the session's unit and decision counts without reading every row (final review B M-3)", async () => {
    const { db, state } = seedRepoAndSession();
    db.createSession({ id: "sess_b", repoId: "repo_a", prompt: "other", state: "completed" });
    const ts = "2026-10-03T00:00:00.000Z";
    for (const id of ["cu_1", "cu_2"]) {
      db.upsertChangeUnit({
        id, sessionId: "sess_b", title: id, category: "implementation", status: "validated", files: ["src/a.ts"], symbols: [],
        interfacesChanged: [], schemaChanges: [], dependencyChanges: [], relatedDecisions: [], validationResults: [],
        evidence: [], createdAt: ts, updatedAt: ts,
      });
    }
    db.upsertDecision({
      id: "dec_1", sessionId: "sess_b", title: "Fail open?", context: "", severity: "required",
      options: [{ id: "yes", label: "Yes", description: "" }], affectedChangeUnits: [], evidence: [], status: "open", ts,
    });
    const listUnits = vi.spyOn(db, "listChangeUnits");
    const listDecisions = vi.spyOn(db, "listDecisions");
    const send = vi.fn();
    setMainWindow({ isDestroyed: () => false, webContents: { send } } as unknown as Parameters<typeof setMainWindow>[0]);
    try {
      const { runtime } = stubRuntime();
      const handlers = registerAndCapture({ ...makeDeps(db, runtime, state), explainer: explainerSpy().registry });
      await handlers.get(RendererToMainLocalChannels.sessionSwitch)!(TRUSTED_EVENT, { sessionId: "sess_b" });
      expect(send).toHaveBeenCalledWith(
        "session:selected",
        expect.objectContaining({ sessionId: "sess_b", state: "completed", changeUnitCount: 2, decisionCount: 1 }),
      );
      expect(listUnits).not.toHaveBeenCalled();
      expect(listDecisions).not.toHaveBeenCalled();
    } finally {
      setMainWindow(null);
      db.close();
    }
  });

  it("overview:rescan forwards the root from the main window and is denied to trace windows", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime } = stubRuntime();
    const main = explainerSpy();
    const mainHandlers = registerAndCapture({ ...makeDeps(db, runtime, state), explainer: main.registry });
    await mainHandlers.get(RendererToMainChannels.overviewRescan)!(TRUSTED_EVENT, { repoRoot: "/a" });
    expect(main.calls).toEqual(["rescan /a"]);

    const trace = explainerSpy();
    const traceHandlers = registerAndCapture({ ...makeDeps(db, runtime, state, () => "trace"), explainer: trace.registry });
    await expect(
      traceHandlers.get(RendererToMainChannels.overviewRescan)!(TRUSTED_EVENT, { repoRoot: "/a" }),
    ).rejects.toMatchObject({ code: "UNTRUSTED_SENDER" });
    expect(trace.calls).toEqual([]);
    db.close();
  });

  it("overview:rescan rejects a root that is not the open repo, a closed repo and an invalid payload", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime } = stubRuntime();
    const { registry, calls } = explainerSpy();
    const handlers = registerAndCapture({ ...makeDeps(db, runtime, state), explainer: registry });
    const rescan = handlers.get(RendererToMainChannels.overviewRescan)!;
    await expect(asRenderer(rescan(TRUSTED_EVENT, { repoRoot: "/elsewhere" }))).rejects.toMatchObject({ code: "NO_ACTIVE_SESSION" });
    await expect(rescan(TRUSTED_EVENT, { repoRoot: "" })).rejects.toMatchObject({ code: "INVALID_PAYLOAD" });
    await expect(rescan(TRUSTED_EVENT, { repoRoot: "/a", extra: true })).resolves.toBeNull();
    state.repo = null;
    await expect(asRenderer(rescan(TRUSTED_EVENT, { repoRoot: "/a" }))).rejects.toMatchObject({ code: "NO_ACTIVE_SESSION" });
    expect(calls).toEqual(["rescan /a"]);
    db.close();
  });

  it("logs a throwing explainer and still starts the session and closes the repo (spec §6.6)", async () => {
    const { db, state } = seedDraft();
    const { runtime, calls } = stubRuntime();
    const log = vi.fn();
    const boom = (): never => {
      throw new Error("stage exploded");
    };
    const registry: ExplainerRegistry = { ...explainerSpy().registry, sessionStarted: boom, repoClosed: boom };
    const handlers = registerAndCapture({ ...makeDeps(db, runtime, state), log, explainer: registry });

    await expect(
      handlers.get(RendererToMainChannels.sessionStart)!(TRUSTED_EVENT, { repoId: "repo_a", sessionId: "sess_draft", prompt: "go" }),
    ).resolves.toBeNull();
    expect(calls.map((call) => call.method)).toContain("startSession");
    expect(state.session?.id).toBe("sess_draft");
    expect(log).toHaveBeenCalledWith("explainer sessionStarted failed: stage exploded");

    await expect(handlers.get(RendererToMainChannels.repoClose)!(TRUSTED_EVENT, { repoId: "repo_a" })).resolves.toBeNull();
    expect(state.repo).toBeNull();
    expect(log).toHaveBeenCalledWith("explainer repoClosed failed: stage exploded");
    db.close();
  });
});

describe("narrator setting and Inspect log (N-4, spec E15 and §6.3)", () => {
  function narratorStub(availability: "on" | "off_setting" = "on") {
    const setEnabled = vi.fn();
    const narrator: NarratorSwitch = {
      current: () => null,
      availability: () => availability,
      setEnabled,
      refresh: () => undefined,
      subscribe: () => () => undefined,
    };
    return { narrator, setEnabled };
  }

  it("preferences:set explainWithModel false turns the narrator off and persists the choice", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime } = stubRuntime();
    const { narrator, setEnabled } = narratorStub();
    const handlers = registerAndCapture({ ...makeDeps(db, runtime, state), narrator });
    const result = await handlers.get("preferences:set")!(TRUSTED_EVENT, { explainWithModel: false });
    expect(result).toMatchObject({ explainWithModel: false });
    expect(setEnabled).toHaveBeenCalledWith(false);
    expect(db.getPreference(EXPLAIN_WITH_MODEL_PREF_KEY)).toBe(false);
    db.close();
  });

  it("preferences:get, the preferences:set reply and the preferences:updated broadcast carry the narrator availability", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime } = stubRuntime();
    // No key: the switch never builds a client and never reads process.env.
    const narrator = createNarratorSwitch({ enabled: true, env: {} });
    const send = vi.fn();
    setMainWindow({ isDestroyed: () => false, webContents: { send } } as unknown as Parameters<typeof setMainWindow>[0]);
    try {
      const handlers = registerAndCapture({ ...makeDeps(db, runtime, state), narrator });
      await expect(handlers.get("preferences:get")!(TRUSTED_EVENT, {})).resolves.toMatchObject({
        explainWithModel: true,
        narratorAvailability: "off_no_key",
      });
      await expect(handlers.get("preferences:set")!(TRUSTED_EVENT, { explainWithModel: false })).resolves.toMatchObject({
        explainWithModel: false,
        narratorAvailability: "off_setting",
      });
      expect(send).toHaveBeenCalledWith(
        "preferences:updated",
        expect.objectContaining({ explainWithModel: false, narratorAvailability: "off_setting" }),
      );
    } finally {
      setMainWindow(null);
      db.close();
    }
  });

  it("debug:listNarratorCalls returns availability and the newest calls first", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime } = stubRuntime();
    const narratorCalls = createNarratorCallLog();
    for (const id of ["narr_a", "narr_b"]) {
      narratorCalls.record({
        id, ts: "2026-10-02T09:00:00.000Z", repoRoot: "/a", question: "describeComponents", model: "claude-haiku-4-5-20251001",
        ms: 5, batchSize: 1, accepted: 1, dropped: 0, discarded: false, inputTokens: null, outputTokens: null, costUsd: null, error: null, reasons: [],
      });
    }
    const handlers = registerAndCapture({ ...makeDeps(db, runtime, state), narrator: narratorStub("off_setting").narrator, narratorCalls });
    const result = (await handlers.get("debug:listNarratorCalls")!(TRUSTED_EVENT, { limit: 10 })) as {
      availability: string;
      calls: { id: string }[];
    };
    expect(result.availability).toBe("off_setting");
    expect(result.calls.map((call) => call.id)).toEqual(["narr_b", "narr_a"]);
    db.close();
  });

  it("denies debug:listNarratorCalls to a trace window", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime } = stubRuntime();
    const handlers = registerAndCapture({ ...makeDeps(db, runtime, state, () => "trace"), narratorCalls: createNarratorCallLog() });
    await expect(handlers.get("debug:listNarratorCalls")!(TRUSTED_EVENT, {})).rejects.toMatchObject({ code: "UNTRUSTED_SENDER" });
    db.close();
  });

  it("debug:listNarratorCalls answers only what DebugNarratorCallsPayloadSchema allows and leaves out a bad record (N-4 review, I-3)", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime } = stubRuntime();
    const record = {
      id: "narr_a", ts: "2026-10-02T09:00:00.000Z", repoRoot: "/a", question: "describeComponents" as const, model: "claude-haiku-4-5-20251001",
      ms: 5, batchSize: 1, accepted: 1, dropped: 0, discarded: false, inputTokens: null, outputTokens: null, costUsd: null, error: null, reasons: [],
    };
    const listing = (calls: unknown[]): NarratorCallLog => ({ record: () => undefined, list: () => calls as NarratorCallRecord[] });
    const list = (narratorCalls: NarratorCallLog) =>
      registerAndCapture({ ...makeDeps(db, runtime, state), narrator: narratorStub().narrator, narratorCalls }).get("debug:listNarratorCalls")!(
        TRUSTED_EVENT,
        {},
      );

    await expect(list(listing([{ ...record, prompt: "model text never crosses IPC" }]))).resolves.toEqual({ availability: "on", calls: [record] });
    // One out-of-cap record is left out; the rest of the list still reaches Inspect.
    await expect(list(listing([{ ...record, id: "narr_bad", model: "m".repeat(65) }, record]))).resolves.toEqual({
      availability: "on",
      calls: [record],
    });
    await expect(list(listing([{ ...record, error: "e".repeat(65) }]))).resolves.toEqual({ availability: "on", calls: [] });

    // One handler logs the error code once, on the first record it leaves out.
    const logged: string[] = [];
    const handler = registerAndCapture({
      ...makeDeps(db, runtime, state),
      log: (message: string) => logged.push(message),
      narrator: narratorStub().narrator,
      narratorCalls: listing([{ ...record, model: "m".repeat(65) }, { ...record, error: "e".repeat(65) }, record]),
    }).get("debug:listNarratorCalls")!;
    await handler(TRUSTED_EVENT, {});
    await handler(TRUSTED_EVENT, {});
    expect(logged.filter((line) => line.startsWith("narrator_record_dropped:"))).toEqual([
      "narrator_record_dropped: debug:listNarratorCalls left out a call record that fails NarratorCallRecordSchema (model: too_big)",
    ]);
    db.close();
  });
});

const selectionsDuring = (run: () => Promise<void>): Promise<Record<string, unknown>[]> => pushesDuring("session:selected", run);

/** The payloads of one channel that main pushed to a stand-in main window while `run` ran. */
async function pushesDuring(channel: string, run: () => Promise<void>): Promise<Record<string, unknown>[]> {
  const send = vi.fn();
  setMainWindow({ isDestroyed: () => false, webContents: { send } } as unknown as Parameters<typeof setMainWindow>[0]);
  try {
    await run();
  } finally {
    setMainWindow(null);
  }
  return send.mock.calls.filter(([name]) => name === channel).map(([, payload]) => payload as Record<string, unknown>);
}

describe("a session whose agent is gone (reopened after a restart, or out of resumes)", () => {
  it("session:selected says the session cannot be continued, with its task and its real times", async () => {
    const { db, state } = seedRepoAndSession();
    db.createSession({ id: "sess_old", repoId: "repo_a", prompt: "add rate limiting" });
    db.setSessionPrompt("sess_old", "add rate limiting", "2026-10-01T10:00:00.000Z");
    db.setSessionState("sess_old", "completed");
    db.setSessionEnded("sess_old", "2026-10-01T10:12:00.000Z");
    const handlers = registerAndCapture(makeDeps(db, stubRuntime(false).runtime, state));
    const states = await selectionsDuring(async () => {
      await handlers.get(RendererToMainLocalChannels.sessionSwitch)!(TRUSTED_EVENT, { sessionId: "sess_old" });
    });
    expect(states).toEqual([
      expect.objectContaining({
        sessionId: "sess_old",
        resumable: false,
        prompt: "add rate limiting",
        startedAt: "2026-10-01T10:00:00.000Z",
        endedAt: "2026-10-01T10:12:00.000Z",
      }),
    ]);
    db.close();
  });

  it("session:selected brings the instructions the window has to show, the one that may have run included", async () => {
    const { db, state } = seedRepoAndSession();
    db.createSession({ id: "sess_old", repoId: "repo_a", prompt: "add rate limiting", state: "failed" });
    db.upsertInstruction({ sessionId: "sess_old", instructionId: "ins_1", mode: "queue", text: "also add tests" });
    db.claimInstruction("sess_old", "ins_1");
    const handlers = registerAndCapture({
      ...makeDeps(db, stubRuntime(false).runtime, state),
      instructionRouter: new InstructionRouter({
        db,
        deliverer: { deliver: async () => "declined", cancel: async () => {}, starting: () => null },
        emit: () => {},
      }),
    });
    const selected = await selectionsDuring(async () => {
      await handlers.get(RendererToMainLocalChannels.sessionSwitch)!(TRUSTED_EVENT, { sessionId: "sess_old" });
    });
    expect(selected).toEqual([
      expect.objectContaining({ sessionId: "sess_old", pending: [expect.objectContaining({ id: "ins_1", mayHaveRun: true })] }),
    ]);
    db.close();
  });

  it("agent:sendInstruction is refused before anything is queued for it", async () => {
    const { db, state } = seedRepoAndSession();
    const admit = vi.fn(async () => {});
    const handlers = registerAndCapture({
      ...makeDeps(db, stubRuntime(false).runtime, state),
      instructionRouter: { admit, reloadPending: async () => {} } as unknown as IpcDeps["instructionRouter"],
    });
    const error = await Promise.resolve(
      handlers.get(RendererToMainChannels.agentSendInstruction)!(TRUSTED_EVENT, {
        id: "ins_1",
        sessionId: "sess_a",
        text: "also add tests",
        mode: "queue",
        ts: "2026-10-03T00:00:00.000Z",
      }),
    ).then(
      () => null,
      (thrown: unknown) => deserializeIpcError(thrown),
    );
    expect(error).toMatchObject({ code: "SESSION_NOT_RUNNING" });
    expect(admit).not.toHaveBeenCalled();
    expect(db.listPendingInstructions("sess_a")).toEqual([]);
    db.close();
  });
});

/** A repository with one commit, in a temporary folder. */
function tempRepository(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "jevcode-ipc-repo-"));
  const git = (...args: string[]): void => {
    execFileSync("git", ["-c", "user.email=test@jevcode.local", "-c", "user.name=test", ...args], { cwd: dir });
  };
  git("init", "-q");
  writeFileSync(path.join(dir, "README.md"), "# demo\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return dir;
}

describe("the window and main act on the same session", () => {
  it("an action reaches the session the window names, not the one main last opened", async () => {
    const { db, state } = seedRepoAndSession();
    db.createSession({ id: "sess_b", repoId: "repo_a", prompt: "other", state: "running" });
    db.upsertRepository({ id: "repo_z", path: "/z", gitRoot: "/z" });
    db.createSession({ id: "sess_z", repoId: "repo_z", prompt: "elsewhere", state: "running" });
    const { runtime, calls } = stubRuntime();
    const handlers = registerAndCapture(makeDeps(db, runtime, state));
    const invoke = handlers.get(RendererToMainChannels.actionInvoke)!;

    await invoke(TRUSTED_EVENT, { sessionId: "sess_b", action: "continue_task", params: {} });
    expect(calls.filter((call) => call.method === "resume").map((call) => call.args[0])).toEqual(["sess_b"]);

    await handlers.get(RendererToMainChannels.surfacePin)!(TRUSTED_EVENT, { sessionId: "sess_b", surfaceId: "s1", pinned: true });
    expect(calls.find((call) => call.method === "pinSurface")?.args).toEqual(["sess_b", "s1", true]);

    await expect(
      Promise.resolve(invoke(TRUSTED_EVENT, { sessionId: "sess_z", action: "continue_task", params: {} })),
    ).rejects.toThrow(/NO_ACTIVE_SESSION/);
    db.close();
  });

  it("opening the repository that is already open keeps the session on screen; New task shows the draft", async () => {
    const dir = tempRepository();
    const db = openDb({ dbPath: ":memory:" });
    const state = createAppState();
    const handlers = registerAndCapture(makeDeps(db, stubRuntime().runtime, state));
    const open = handlers.get(RendererToMainChannels.repoOpen)!;
    try {
      const opened = await selectionsDuring(async () => {
        await open(TRUSTED_EVENT, { path: dir });
      });
      const draftId = state.session!.id;
      expect(opened.map((payload) => payload.sessionId)).toEqual([draftId]);

      // The draft gets a task; the window then shows that session.
      db.setSessionPrompt(draftId, "add rate limiting");
      db.setSessionState(draftId, "running");

      const reopened = await selectionsDuring(async () => {
        await open(TRUSTED_EVENT, { path: dir });
      });
      expect(state.session?.id).toBe(draftId);
      expect(reopened.map((payload) => payload.sessionId)).toEqual([draftId]);

      const fresh = await selectionsDuring(async () => {
        await handlers.get(RendererToMainLocalChannels.sessionNew)!(TRUSTED_EVENT, { repoId: state.repo!.id });
      });
      expect(state.session?.id).not.toBe(draftId);
      expect(fresh).toEqual([expect.objectContaining({ sessionId: state.session!.id, prompt: "", state: "starting" })]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("session:start acts on the draft it names and never selects", () => {
  it.each(["switch", "close"] as const)("a slow start leaves the later %s in place", async (choice) => {
    const { db, state } = seedDraft();
    let finish = (): void => {};
    const { runtime } = stubRuntime();
    const slow = new Proxy(runtime, {
      get: (target, prop) =>
        prop === "startSession" ? () => new Promise<void>((resolve) => (finish = resolve)) : Reflect.get(target, prop),
    });
    const handlers = registerAndCapture(makeDeps(db, slow, state));
    const starting = handlers.get(RendererToMainChannels.sessionStart)!(TRUSTED_EVENT, {
      repoId: "repo_a", sessionId: "sess_draft", prompt: "go",
    });
    if (choice === "switch") {
      await handlers.get(RendererToMainLocalChannels.sessionSwitch)!(TRUSTED_EVENT, { sessionId: "sess_a" });
    } else {
      await handlers.get(RendererToMainChannels.repoClose)!(TRUSTED_EVENT, { repoId: "repo_a" });
    }
    finish();
    await starting;
    expect(state.session?.id).toBe(choice === "switch" ? "sess_a" : undefined);
    db.close();
  });

  it("a repository that is still being read does not replace one chosen later", async () => {
    const dir = tempRepository();
    const { db, state } = seedDraft();
    const handlers = registerAndCapture(makeDeps(db, stubRuntime().runtime, state));
    const opening = handlers.get(RendererToMainChannels.repoOpen)!(TRUSTED_EVENT, { path: dir });
    await handlers.get(RendererToMainLocalChannels.sessionSwitch)!(TRUSTED_EVENT, { sessionId: "sess_a" });
    await opening;
    expect(state.repo?.id).toBe("repo_a");
    expect(state.session?.id).toBe("sess_a");
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts the named draft while another session is on screen, and only once", async () => {
    const { db, state } = seedDraft();
    state.session = db.getSession("sess_a")!;
    const { runtime, calls } = stubRuntime();
    const handlers = registerAndCapture(makeDeps(db, runtime, state));
    const start = handlers.get(RendererToMainChannels.sessionStart)!;
    const request = { repoId: "repo_a", sessionId: "sess_draft", prompt: "go" };
    await start(TRUSTED_EVENT, request);
    await expect(Promise.resolve(start(TRUSTED_EVENT, { ...request, prompt: "again" }))).rejects.toThrow();
    expect(calls.filter((call) => call.method === "startSession").map((call) => call.args[0])).toEqual([
      expect.objectContaining({ sessionId: "sess_draft", prompt: "go" }),
    ]);
    expect(db.getSession("sess_a")?.prompt).toBe("demo");
    db.close();
  });

  it("a start that failed can be tried again while its task box is shown, and is a failed session after that", async () => {
    const { db, state } = seedDraft();
    const { runtime } = stubRuntime();
    const failing = new Proxy(runtime, {
      get: (target, prop) => {
        if (prop === "hasSession") return () => false;
        return prop === "startSession" ? () => Promise.reject(new Error("no agent")) : Reflect.get(target, prop);
      },
    });
    const handlers = registerAndCapture(makeDeps(db, failing, state));
    const start = (): Promise<unknown> =>
      Promise.resolve(
        handlers.get(RendererToMainChannels.sessionStart)!(TRUSTED_EVENT, { repoId: "repo_a", sessionId: "sess_draft", prompt: "go" }),
      );
    const told = await pushesDuring("session:state", () => expect(start()).rejects.toThrow(/no agent/));
    expect(told).toEqual([expect.objectContaining({ sessionId: "sess_draft", prompt: "", state: "starting" })]);
    expect(db.findDraftSession("repo_a")?.id).toBe("sess_draft");
    state.session = db.getSession("sess_a")!;
    await expect(start()).rejects.toThrow(/no agent/);
    expect(db.getSession("sess_draft")).toMatchObject({ prompt: "go", state: "failed" });
    db.close();
  });
});

describe("debug:listEvents reads the end of a long session", () => {
  it("returns the newest rows, oldest of them first, and only the asked types", async () => {
    const { db, state } = seedRepoAndSession();
    for (let index = 1; index <= 6; index += 1) {
      if (index % 2 === 1) {
        db.appendAgentEvent("sess_a", { type: "agent_completed", sessionId: "sess_a", ts: `2026-10-03T00:00:0${index}.000Z` });
      } else {
        db.upsertDecision({
          id: `dec_${index}`, sessionId: "sess_a", title: "Fail open?", context: "", severity: "optional",
          options: [{ id: "yes", label: "Yes", description: "" }], affectedChangeUnits: [], evidence: [], status: "open",
        });
      }
    }
    const handlers = registerAndCapture(makeDeps(db, stubRuntime().runtime, state));
    const list = handlers.get(RendererToMainLocalChannels.debugListEvents)!;
    const seqs = async (request: Record<string, unknown>): Promise<number[]> =>
      ((await list(TRUSTED_EVENT, request)) as { events: { seq: number }[] }).events.map((event) => event.seq);

    expect(await seqs({ sessionId: "sess_a", limit: 3 })).toEqual([4, 5, 6]);
    expect(await seqs({ sessionId: "sess_a", limit: 2, types: ["decision"] })).toEqual([4, 6]);
    db.close();
  });
});

describe("main-window host actions are checked in main (spec §4.3, §10)", () => {
  it("a trace window cannot answer a decision", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime, calls } = stubRuntime();
    const handlers = registerAndCapture(makeDeps(db, runtime, state, () => "trace"));
    await expect(
      handlers.get(RendererToMainChannels.actionInvoke)!(TRUSTED_EVENT, {
        sessionId: "sess_a",
        action: "answer_decision",
        params: { decisionId: "dec_1", decision: { decision: "x" } },
      }),
    ).rejects.toMatchObject({ code: "UNTRUSTED_SENDER" });
    expect(calls).toEqual([]);
    db.close();
  });
});

function memoryStore(env: Record<string, string | undefined> = {}, canEncrypt = true) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "jevcode-ipc-secrets-"));
  const store = createSecretsStore({
    filePath: path.join(dir, "secrets.json"),
    crypto: {
      isEncryptionAvailable: () => canEncrypt,
      encryptString: (plain) => Buffer.from(`enc:${plain}`),
      decryptString: (cipher) => cipher.toString().slice(4),
    },
    env,
  });
  return { store, dir };
}

describe("secrets IPC (settings page)", () => {
  it("returns statuses only and saves, removes and tests keys", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime } = stubRuntime();
    const { store, dir } = memoryStore();
    const checkKey = vi.fn(async (_apiKey: string) => ({ result: "ok" as const }));
    const handlers = registerAndCapture({ ...makeDeps(db, runtime, state), secrets: store, checkKey });
    const set = handlers.get("secrets:set")!;
    const view = (await set(TRUSTED_EVENT, { name: "ANTHROPIC_API_KEY", value: "sk-ant-abcdef-7777" })) as { keys: { source: string; last4: string }[] };
    expect(view.keys[0]).toMatchObject({ source: "app", last4: "7777" });
    expect(JSON.stringify(view)).not.toContain("sk-ant-abcdef-7777");
    await expect(handlers.get("secrets:test")!(TRUSTED_EVENT, { name: "ANTHROPIC_API_KEY" })).resolves.toEqual({ result: "ok" });
    expect(checkKey).toHaveBeenCalledWith("sk-ant-abcdef-7777");
    await expect(handlers.get("secrets:remove")!(TRUSTED_EVENT, { name: "ANTHROPIC_API_KEY" })).resolves.toMatchObject({ keys: [{ source: "none" }, { source: "none" }] });
    await expect(handlers.get("secrets:test")!(TRUSTED_EVENT, { name: "ANTHROPIC_API_KEY" })).resolves.toEqual({ result: "error" });
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("maps refusals to typed errors that do not repeat the value", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime } = stubRuntime();
    const { store, dir } = memoryStore({}, false);
    const handlers = registerAndCapture({ ...makeDeps(db, runtime, state), secrets: store });
    await expect(handlers.get("secrets:set")!(TRUSTED_EVENT, { name: "ANTHROPIC_API_KEY", value: "sk-ant-abcdef-7777" })).rejects.toMatchObject({
      message: expect.not.stringContaining("sk-ant-abcdef-7777"),
    });
    await expect(handlers.get("secrets:set")!(TRUSTED_EVENT, { name: "ANTHROPIC_API_KEY", value: "has space" })).rejects.toMatchObject({
      message: expect.not.stringContaining("has space"),
    });
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("rejects every secrets channel from a trace window (Review Focus 5)", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime } = stubRuntime();
    const { store, dir } = memoryStore();
    const handlers = registerAndCapture({ ...makeDeps(db, runtime, state, () => "trace"), secrets: store });
    for (const [channel, payload] of [
      ["secrets:status", {}],
      ["secrets:set", { name: "ANTHROPIC_API_KEY", value: "sk-x" }],
      ["secrets:remove", { name: "ANTHROPIC_API_KEY" }],
      ["secrets:test", { name: "ANTHROPIC_API_KEY" }],
    ] as const) {
      await expect(handlers.get(channel)!(TRUSTED_EVENT, payload)).rejects.toMatchObject({ code: "UNTRUSTED_SENDER" });
    }
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reports through preferences:get the narrator availability that follows a saved key", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime } = stubRuntime();
    const { store, dir } = memoryStore();
    const narrator = createNarratorSwitch({ enabled: true, env: {}, apiKey: () => store.active("ANTHROPIC_API_KEY"), createClient: () => createFakeNarratorClient({}) });
    store.subscribe(() => narrator.refresh());
    const handlers = registerAndCapture({ ...makeDeps(db, runtime, state), secrets: store, narrator });
    await expect(handlers.get("preferences:get")!(TRUSTED_EVENT, {})).resolves.toMatchObject({ narratorAvailability: "off_no_key" });
    await handlers.get("secrets:set")!(TRUSTED_EVENT, { name: "ANTHROPIC_API_KEY", value: "sk-ant-abcdef-7777" });
    await expect(handlers.get("preferences:get")!(TRUSTED_EVENT, {})).resolves.toMatchObject({ narratorAvailability: "on" });
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Records what main pushes to the window (sendToRenderer). */
  function captureWindow(): ReturnType<typeof vi.fn> {
    const send = vi.fn();
    setMainWindow({ isDestroyed: () => false, webContents: { send } } as unknown as Parameters<typeof setMainWindow>[0]);
    return send;
  }
  const pushed = (send: ReturnType<typeof vi.fn>, channel: string): unknown[] =>
    send.mock.calls.filter(([name]) => name === channel).map(([, payload]) => payload as unknown);

  it("pushes secrets:updated and preferences:updated after a save and a removal, never with the key (secrets:updated fan-out)", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime } = stubRuntime();
    const { store, dir } = memoryStore();
    const narrator = createNarratorSwitch({ enabled: true, env: {}, apiKey: () => store.active("ANTHROPIC_API_KEY"), createClient: () => createFakeNarratorClient({}) });
    store.subscribe(() => narrator.refresh());
    const send = captureWindow();
    try {
      const handlers = registerAndCapture({ ...makeDeps(db, runtime, state), secrets: store, narrator });
      const reply = await handlers.get("secrets:set")!(TRUSTED_EVENT, { name: "ANTHROPIC_API_KEY", value: "sk-ant-abcdef-7777" });
      expect(send.mock.calls.map(([name]) => name as string).sort()).toEqual(["preferences:updated", "secrets:updated"]);
      expect(pushed(send, "secrets:updated")).toEqual([reply]);
      expect(pushed(send, "secrets:updated")[0]).toMatchObject({ keys: [{ name: "ANTHROPIC_API_KEY", source: "app", last4: "7777" }, { source: "none" }] });
      expect(pushed(send, "preferences:updated")).toEqual([expect.objectContaining({ narratorAvailability: "on" })]);
      expect(JSON.stringify(send.mock.calls)).not.toContain("sk-ant-abcdef-7777");

      send.mockClear();
      await handlers.get("secrets:remove")!(TRUSTED_EVENT, { name: "ANTHROPIC_API_KEY" });
      expect(send.mock.calls.map(([name]) => name as string).sort()).toEqual(["preferences:updated", "secrets:updated"]);
      expect(pushed(send, "secrets:updated")[0]).toMatchObject({ keys: [{ name: "ANTHROPIC_API_KEY", set: false, source: "none" }, { source: "none" }] });
      expect(pushed(send, "preferences:updated")).toEqual([expect.objectContaining({ narratorAvailability: "off_no_key" })]);
    } finally {
      setMainWindow(null);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pushes nothing after a refused save", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime } = stubRuntime();
    const cannotEncrypt = memoryStore({}, false);
    const canEncrypt = memoryStore();
    const send = captureWindow();
    try {
      for (const store of [cannotEncrypt.store, canEncrypt.store]) {
        const handlers = registerAndCapture({ ...makeDeps(db, runtime, state), secrets: store });
        const value = store === cannotEncrypt.store ? "sk-ant-abcdef-7777" : "has space";
        await expect(handlers.get("secrets:set")!(TRUSTED_EVENT, { name: "ANTHROPIC_API_KEY", value })).rejects.toBeTruthy();
      }
      expect(send).not.toHaveBeenCalled();
    } finally {
      setMainWindow(null);
      db.close();
      rmSync(cannotEncrypt.dir, { recursive: true, force: true });
      rmSync(canEncrypt.dir, { recursive: true, force: true });
    }
  });

  it("refuses secrets:status with SECRETS_UNAVAILABLE when main has no secrets store", async () => {
    const { db, state } = seedRepoAndSession();
    const { runtime } = stubRuntime();
    const handlers = registerAndCapture(makeDeps(db, runtime, state));
    const status = Promise.resolve(handlers.get("secrets:status")!(TRUSTED_EVENT, {})).catch((error: unknown) => {
      throw deserializeIpcError(error);
    });
    await expect(status).rejects.toMatchObject({ code: "SECRETS_UNAVAILABLE" });
    db.close();
  });
});

it("stores the backend and Jev client and reports environment overrides", async () => {
  const { db, state } = seedRepoAndSession();
  const { runtime } = stubRuntime();
  const handlers = registerAndCapture({ ...makeDeps(db, runtime, state), env: { JEVC_AGENT: "mock" } });
  await expect(handlers.get("preferences:set")!(TRUSTED_EVENT, { agentBackend: "codex", jevClient: "offline" })).resolves.toMatchObject({
    agentBackend: "codex",
    jevClient: "offline",
    agentBackendOverride: "mock",
  });
  expect(db.getPreference("agent.backend")).toBe("codex");
  expect(db.getPreference("jev.client")).toBe("offline");
  db.close();
});
