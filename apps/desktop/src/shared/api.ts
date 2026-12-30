import {
  AgentInstructionStatePayloadSchema,
  MainToRendererChannels,
} from "@jevcode/contracts";
import type {
  EventStoreType,
  TraceRow,
  TraceRowsPage,
  TraceSessionSummary,
} from "@jevcode/contracts";
import type { z } from "zod";

import { IpcError } from "./errors.js";
import type { ApiKeyName, KeyTestResult, SecretsView } from "./secrets.js";
import {
  fromMainRegistry,
  parseFromMain,
  parseToMain,
} from "./ipc-registry.js";
import type {
  FromMainChannelName,
  FromMainPayload,
  ToMainChannelName,
} from "./ipc-registry.js";
import {
  MainToRendererLocalChannels,
} from "./local-channels.js";
import type {
  ComposerPrefillPayload,
  DebugEventsPayload,
  DebugJevDecisionsPayload,
  DebugNarratorCallsPayload,
  DebugTelemetryPayload,
  RecentReposPayload,
  RepositorySummary,
  RepoSessionsPayload,
  SessionSummary,
} from "./local-channels.js";
import type {
  AgentPreferencesPatch,
  PreferencesView,
} from "./prefs.js";

export const IPC_ERROR_PREFIX = "jevcode.ipc.";

export type AgentInstructionStatePayload = z.infer<
  typeof AgentInstructionStatePayloadSchema
>;

// The preload sandbox stubs node:crypto, so instruction ids are generated
// without it. Collisions are additionally protected by the durable inbox's
// (sessionId, instructionId) idempotency.
function newInstructionId(): string {
  return `instr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

export function serializeIpcError(error: unknown): Error {
  if (error instanceof IpcError) {
    return new Error(`${IPC_ERROR_PREFIX}${error.code}: ${error.message}`);
  }
  return error instanceof Error ? error : new Error(String(error));
}

export function deserializeIpcError(error: unknown): unknown {
  const message = error instanceof Error ? error.message : String(error);
  const pattern = new RegExp(`${IPC_ERROR_PREFIX.replace(".", "\\.")}([A-Z_]+):\\s*(.*)$`, "s");
  const match = pattern.exec(message);
  if (match) {
    const code = match[1];
    const detail = match[2];
    return new IpcError(code as IpcError["code"], detail ?? message);
  }
  return error;
}

export interface ApiDeps {
  invoke(channel: string, payload: unknown): Promise<unknown>;
  on(channel: string, listener: (payload: unknown) => void): () => void;
  platform: string;
}

export interface JevcodeApi {
  platform: string;
  repo: {
    browse(): Promise<void>;
    open(path: string): Promise<void>;
    listRecent(limit?: number): Promise<RepositorySummary[]>;
    listSessions(repoId: string): Promise<SessionSummary[]>;
    close(repoId: string): Promise<void>;
  };
  session: {
    /** Starts the draft session whose task box the task was written in. */
    start(repoId: string, sessionId: string, prompt: string): Promise<void>;
    stop(sessionId: string): Promise<void>;
    switchTo(sessionId: string): Promise<void>;
    /** New task: shows the open repository's draft session, which has the task box. */
    newTask(repoId: string): Promise<void>;
  };
  agent: {
    interrupt(sessionId: string): Promise<void>;
    resume(sessionId: string): Promise<void>;
    sendInstruction(
      sessionId: string,
      text: string,
      mode?: "queue" | "steer",
    ): Promise<void>;
    cancelInstruction(sessionId: string, instructionId: string): Promise<void>;
  };
  action: {
    /** sessionId: the session the window shows; main acts on that session only. */
    invoke(
      sessionId: string,
      action: string,
      params: Record<string, unknown>,
      surfaceId?: string,
    ): Promise<void>;
  };
  terminal: {
    input(sessionId: string, data: string): Promise<void>;
    resize(sessionId: string, cols: number, rows: number): Promise<void>;
    getScrollback(sessionId: string, maxLines?: number): Promise<string[]>;
  };
  surface: {
    pin(sessionId: string, surfaceId: string, pinned: boolean): Promise<void>;
    dismiss(sessionId: string, surfaceId: string): Promise<void>;
  };
  telemetry: {
    flush(sessionId?: string): Promise<{ count: number }>;
  };
  prefs: {
    get(): Promise<PreferencesView>;
    set(patch: AgentPreferencesPatch): Promise<PreferencesView>;
  };
  debug: {
    listTelemetry(
      sessionId?: string,
      limit?: number,
    ): Promise<DebugTelemetryPayload["events"]>;
    /** The session's newest `limit` stored events, oldest of them first; types keeps only those event types. */
    listEvents(
      sessionId?: string,
      limit?: number,
      types?: readonly EventStoreType[],
    ): Promise<DebugEventsPayload["events"]>;
    listJevDecisions(
      sessionId?: string,
      limit?: number,
    ): Promise<DebugJevDecisionsPayload["decisions"]>;
    listNarratorCalls(limit?: number): Promise<DebugNarratorCallsPayload>;
  };
  /**
   * Read-only trace access (R5). The trace window adapts it to the viewer's
   * session-bound TraceSource with createIpcTraceSource(bridge.trace, sessionId).
   * listSessions({ sessionId }) returns that one session even with zero events.
   */
  trace: {
    listSessions(request?: {
      repoId?: string;
      sessionId?: string;
      limit?: number;
    }): Promise<TraceSessionSummary[]>;
    rows(request: { sessionId: string; afterSeq?: number; limit?: number }): Promise<TraceRowsPage>;
    payloads(request: { sessionId: string; seqs: readonly number[] }): Promise<TraceRow[]>;
    /** Opens (or focuses) the session's trace window. Main window only (main/trace-allowlist.ts). */
    open(sessionId: string): Promise<void>;
    /** Hands a review note to the main window's composer. Trace windows only; never sends an instruction. */
    requestChanges(request: { sessionId: string; selected: string; text: string }): Promise<void>;
    /** One-way hint: rows up to lastSeq are stored for sessionId (spec §7). Carries no content. */
    onRowsAvailable(listener: (payload: { sessionId: string; lastSeq: number }) => void): () => void;
  };
  overview: {
    /** "Codebase map unavailable · Retry" (spec §6.6). Main window only; lane 04 (M-6) registers the handler. */
    rescan(repoRoot: string): Promise<void>;
  };
  on<C extends FromMainChannelName>(
    channel: C,
    listener: (payload: FromMainPayload<C>) => void,
  ): () => void;
  onInstructionState(
    listener: (payload: AgentInstructionStatePayload) => void,
  ): () => void;
  secrets: {
    view(): Promise<SecretsView>;
    set(name: ApiKeyName, value: string): Promise<SecretsView>;
    remove(name: ApiKeyName): Promise<SecretsView>;
    test(name: "ANTHROPIC_API_KEY"): Promise<KeyTestResult>;
  };
  onSecretsUpdated(listener: (view: SecretsView) => void): () => void;
  onPrefsUpdated(listener: (payload: PreferencesView) => void): () => void;
  /** A trace window's "Request changes" note for the composer (spec §8.5). */
  onComposerPrefill(listener: (payload: ComposerPrefillPayload) => void): () => void;
}

export function createJevcodeApi(deps: ApiDeps): JevcodeApi {
  async function invoke<C extends ToMainChannelName>(
    channel: C,
    payload: unknown,
  ): Promise<unknown> {
    parseToMain(channel, payload);
    try {
      return await deps.invoke(channel, payload);
    } catch (error) {
      throw deserializeIpcError(error);
    }
  }

  function on<C extends FromMainChannelName>(
    channel: C,
    listener: (payload: FromMainPayload<C>) => void,
  ): () => void {
    if (fromMainRegistry[channel] === undefined) {
      throw new IpcError(
        "UNKNOWN_CHANNEL",
        `fromMain channel not registered: ${channel}`,
      );
    }
    return deps.on(channel, (payload) => {
      try {
        const parsed = parseFromMain(channel, payload);
        listener(parsed);
      } catch (error) {
        console.error(`[jevcode] dropped invalid payload on ${channel}:`, error);
      }
    });
  }

  return {
    platform: deps.platform,
    repo: {
      browse: async () => {
        await invoke("repo:browse", {});
      },
      open: async (path) => {
        await invoke("repo:open", { path });
      },
      listRecent: async (limit) => {
        const result = (await invoke("repo:listRecent", { limit })) as RecentReposPayload;
        return result.repositories;
      },
      listSessions: async (repoId) => {
        const result = (await invoke("repo:listSessions", { repoId })) as RepoSessionsPayload;
        return result.sessions;
      },
      close: async (repoId) => {
        await invoke("repo:close", { repoId });
      },
    },
    session: {
      start: async (repoId, sessionId, prompt) => {
        await invoke("session:start", { repoId, sessionId, prompt });
      },
      stop: async (sessionId) => {
        await invoke("session:stop", { sessionId });
      },
      switchTo: async (sessionId) => {
        await invoke("session:switch", { sessionId });
      },
      newTask: async (repoId) => {
        await invoke("session:new", { repoId });
      },
    },
    agent: {
      interrupt: async (sessionId) => {
        await invoke("agent:interrupt", { sessionId });
      },
      resume: async (sessionId) => {
        await invoke("agent:resume", { sessionId });
      },
      sendInstruction: async (sessionId, text, mode = "queue") => {
        await invoke("agent:sendInstruction", {
          id: newInstructionId(),
          sessionId,
          mode,
          text,
        });
      },
      cancelInstruction: async (sessionId, instructionId) => {
        await invoke("agent:cancelInstruction", { sessionId, instructionId });
      },
    },
    action: {
      invoke: async (sessionId, action, params, surfaceId) => {
        await invoke("action:invoke", { sessionId, action, params, surfaceId });
      },
    },
    terminal: {
      input: async (sessionId, data) => {
        await invoke("terminal:input", { sessionId, data });
      },
      resize: async (sessionId, cols, rows) => {
        await invoke("terminal:resize", { sessionId, cols, rows });
      },
      getScrollback: async (sessionId, maxLines) => {
        const result = (await invoke("terminal:getScrollback", {
          sessionId,
          maxLines,
        })) as { lines: string[] };
        return result.lines;
      },
    },
    surface: {
      pin: async (sessionId, surfaceId, pinned) => {
        await invoke("surface:pin", { sessionId, surfaceId, pinned });
      },
      dismiss: async (sessionId, surfaceId) => {
        await invoke("surface:dismiss", { sessionId, surfaceId });
      },
    },
    telemetry: {
      flush: async (sessionId) => {
        return (await invoke("telemetry:flush", { sessionId })) as { count: number };
      },
    },
    prefs: {
      get: async () => {
        return (await invoke("preferences:get", {})) as PreferencesView;
      },
      set: async (patch) => {
        return (await invoke("preferences:set", patch)) as PreferencesView;
      },
    },
    debug: {
      listTelemetry: async (sessionId, limit) => {
        const result = (await invoke("debug:listTelemetry", {
          sessionId,
          limit,
        })) as DebugTelemetryPayload;
        return result.events;
      },
      listEvents: async (sessionId, limit, types) => {
        const result = (await invoke("debug:listEvents", {
          sessionId,
          limit,
          ...(types === undefined ? {} : { types: [...types] }),
        })) as DebugEventsPayload;
        return result.events;
      },
      listJevDecisions: async (sessionId, limit) => {
        const result = (await invoke("debug:listJevDecisions", {
          sessionId,
          limit,
        })) as DebugJevDecisionsPayload;
        return result.decisions;
      },
      listNarratorCalls: async (limit) => {
        return (await invoke("debug:listNarratorCalls", { limit })) as DebugNarratorCallsPayload;
      },
    },
    trace: {
      listSessions: async (request) => {
        const result = (await invoke("trace:listSessions", request ?? {})) as {
          sessions: TraceSessionSummary[];
        };
        return result.sessions;
      },
      rows: async (request) => {
        return (await invoke("trace:rows", request)) as TraceRowsPage;
      },
      payloads: async (request) => {
        const result = (await invoke("trace:payloads", {
          sessionId: request.sessionId,
          seqs: [...request.seqs],
        })) as { rows: TraceRow[] };
        return result.rows;
      },
      open: async (sessionId) => {
        await invoke("trace:open", { sessionId });
      },
      requestChanges: async (request) => {
        await invoke("trace:requestChanges", {
          sessionId: request.sessionId,
          selected: request.selected,
          text: request.text,
        });
      },
      onRowsAvailable: (listener) => on("trace:rowsAvailable", listener),
    },
    overview: {
      rescan: async (repoRoot) => {
        await invoke("overview:rescan", { repoRoot });
      },
    },
    secrets: {
      view: async () => (await invoke("secrets:status", {})) as SecretsView,
      set: async (name, value) => (await invoke("secrets:set", { name, value })) as SecretsView,
      remove: async (name) => (await invoke("secrets:remove", { name })) as SecretsView,
      test: async (name) => (await invoke("secrets:test", { name })) as KeyTestResult,
    },
    onSecretsUpdated: (listener) => on(MainToRendererLocalChannels.secretsUpdated, listener),
    on,
    onInstructionState: (listener) =>
      on(MainToRendererChannels.agentInstructionState, listener),
    onPrefsUpdated: (listener) =>
      on(MainToRendererLocalChannels.preferencesUpdated, listener),
    onComposerPrefill: (listener) =>
      on(MainToRendererLocalChannels.composerPrefill, listener),
  };
}
