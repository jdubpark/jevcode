import { z } from "zod";

import {
  AgentInstructionStatePayloadSchema as ContractInstructionStatePayloadSchema,
  AgentStateSchema,
  EVENT_TYPES,
  MainToRendererChannels,
  RendererToMainChannels,
  SessionStatePayloadSchema as ContractSessionStatePayloadSchema,
  TRACE_LIST_SESSIONS_MAX,
  TRACE_PAYLOADS_MAX,
  TRACE_ROWS_PAGE_MAX,
} from "@jevcode/contracts";

import {
  AGENT_BACKEND_OPTIONS,
  AGENT_MODEL_OPTIONS,
  JEV_CLIENT_OPTIONS,
  REASONING_EFFORT_OPTIONS,
} from "./prefs.js";
import { API_KEY_MAX_LENGTH, API_KEY_NAMES } from "./secrets.js";
import { NARRATOR_AVAILABILITY, NarratorCallRecordSchema } from "./narrator-log.js";

export const RendererToMainLocalChannels = {
  repoBrowse: "repo:browse",
  repoListRecent: "repo:listRecent",
  repoListSessions: "repo:listSessions",
  sessionSwitch: "session:switch",
  sessionNew: "session:new",
  terminalGetScrollback: "terminal:getScrollback",
  debugListTelemetry: "debug:listTelemetry",
  debugListEvents: "debug:listEvents",
  debugListJevDecisions: "debug:listJevDecisions",
  debugListNarratorCalls: "debug:listNarratorCalls",
  preferencesGet: "preferences:get",
  preferencesSet: "preferences:set",
  traceListSessions: "trace:listSessions",
  traceRows: "trace:rows",
  tracePayloads: "trace:payloads",
  traceOpen: "trace:open",
  traceRequestChanges: "trace:requestChanges",
  secretsStatus: "secrets:status",
  secretsSet: "secrets:set",
  secretsRemove: "secrets:remove",
  secretsTest: "secrets:test",
} as const;

export const MainToRendererLocalChannels = {
  recentRepos: "repo:recentRepos",
  repoSessions: "repo:sessions",
  /**
   * The session the window shows from now on: sent only when the person chooses one (opens a repository, a session or
   * a new task, or clicks a notification). session:state reports what a session is doing and never selects it.
   */
  sessionSelected: "session:selected",
  debugTelemetry: "debug:telemetry",
  preferencesUpdated: "preferences:updated",
  composerPrefill: "composer:prefill",
  secretsUpdated: "secrets:updated",
} as const;

export type RendererToMainLocalChannelName =
  (typeof RendererToMainLocalChannels)[keyof typeof RendererToMainLocalChannels];

export type MainToRendererLocalChannelName =
  (typeof MainToRendererLocalChannels)[keyof typeof MainToRendererLocalChannels];

export const RepoBrowsePayloadSchema = z.object({});

export const RepoListRecentPayloadSchema = z.object({
  limit: z.number().int().positive().optional(),
});

export const RepoListSessionsPayloadSchema = z.object({
  repoId: z.string().min(1),
});

export const SessionSwitchPayloadSchema = z.object({
  sessionId: z.string().min(1),
});

/** New task: shows the open repository's draft session, which has the task box. */
export const SessionNewPayloadSchema = z.object({
  repoId: z.string().min(1),
});

// Desktop-side extension of the contracts session:start payload: names the draft
// session to start (the one whose task box was used), and carries the model and
// approval mode through to the adapter's StartSessionInput. This
// entry overrides the contracts schema in the toMain registry (spread after
// `rendererToMainPayloads`), so the extra fields survive zod validation.
export const SessionStartPayloadSchema = z.object({
  repoId: z.string().min(1),
  sessionId: z.string().min(1),
  prompt: z.string(),
  agentId: z.literal("codex").optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  approvalMode: z.enum(["default", "never", "on-failure"]).optional(),
});

export type SessionStartPayload = z.infer<typeof SessionStartPayloadSchema>;

export const TerminalGetScrollbackPayloadSchema = z.object({
  sessionId: z.string().min(1),
  maxLines: z.number().int().positive().optional(),
});

export const TerminalScrollbackResponseSchema = z.object({
  sessionId: z.string().min(1),
  lines: z.array(z.string()),
});

export type TerminalScrollbackResponse = z.infer<
  typeof TerminalScrollbackResponseSchema
>;

export const DebugListTelemetryPayloadSchema = z.object({
  sessionId: z.string().min(1).optional(),
  limit: z.number().int().positive().optional(),
});

/** The session's newest `limit` stored events, oldest of them first. types keeps only rows of those event types. */
export const DebugListEventsPayloadSchema = z.object({
  sessionId: z.string().min(1).optional(),
  limit: z.number().int().positive().optional(),
  types: z.array(z.enum(EVENT_TYPES)).min(1).optional(),
});

export const DebugListJevDecisionsPayloadSchema = z.object({
  sessionId: z.string().min(1).optional(),
  limit: z.number().int().positive().optional(),
});

export const StoredEventSummarySchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  seq: z.number().int(),
  type: z.string().min(1),
  ts: z.string(),
  payload: z.record(z.string(), z.unknown()),
});

export type StoredEventSummary = z.infer<typeof StoredEventSummarySchema>;

export const DebugEventsPayloadSchema = z.object({
  events: z.array(StoredEventSummarySchema),
});

export type DebugEventsPayload = z.infer<typeof DebugEventsPayloadSchema>;

export const DebugJevDecisionsPayloadSchema = z.object({
  decisions: z.array(z.record(z.string(), z.unknown())),
});

export type DebugJevDecisionsPayload = z.infer<
  typeof DebugJevDecisionsPayloadSchema
>;

export const DebugListNarratorCallsPayloadSchema = z.object({
  limit: z.number().int().positive().max(200).optional(),
});

export const DebugNarratorCallsPayloadSchema = z.object({
  availability: z.enum(NARRATOR_AVAILABILITY),
  calls: z.array(NarratorCallRecordSchema),
});

export type DebugNarratorCallsPayload = z.infer<typeof DebugNarratorCallsPayloadSchema>;

export const LocalTelemetryEventSchema = z.object({
  id: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  type: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
  ts: z.string(),
});

export type LocalTelemetryEvent = z.infer<typeof LocalTelemetryEventSchema>;

export const RepositorySummarySchema = z.object({
  repoId: z.string().min(1),
  path: z.string().min(1),
  name: z.string(),
  branch: z.string(),
  lastOpenedAt: z.string(),
});

export type RepositorySummary = z.infer<typeof RepositorySummarySchema>;

export const RecentReposPayloadSchema = z.object({
  repositories: z.array(RepositorySummarySchema),
});

export type RecentReposPayload = z.infer<typeof RecentReposPayloadSchema>;

export const SessionSummarySchema = z.object({
  sessionId: z.string().min(1),
  repoId: z.string().min(1),
  prompt: z.string(),
  state: AgentStateSchema,
  startedAt: z.string(),
});

export type SessionSummary = z.infer<typeof SessionSummarySchema>;

export const RepoSessionsPayloadSchema = z.object({
  sessions: z.array(SessionSummarySchema),
});

export type RepoSessionsPayload = z.infer<typeof RepoSessionsPayloadSchema>;

export const DebugTelemetryPayloadSchema = z.object({
  events: z.array(LocalTelemetryEventSchema),
});

export type DebugTelemetryPayload = z.infer<typeof DebugTelemetryPayloadSchema>;

const AGENT_MODEL_ENUM = z.enum(AGENT_MODEL_OPTIONS);

const REASONING_EFFORT_ENUM = z.enum(REASONING_EFFORT_OPTIONS);

const BUDGET_FRACTION = z
  .string()
  .regex(/^(0(\.\d+)?|1(\.0+)?)$/, "usage budget fraction must be a 0..1 decimal string");

export const AgentPreferencesSchema = z.object({
  model: AGENT_MODEL_ENUM,
  reasoningEffort: REASONING_EFFORT_ENUM,
  usageBudgetFraction: z.union([BUDGET_FRACTION, z.null()]),
  explainWithModel: z.boolean(),
  agentBackend: z.enum(AGENT_BACKEND_OPTIONS),
  jevClient: z.enum(JEV_CLIENT_OPTIONS),
});

export type AgentPreferencesPayload = z.infer<typeof AgentPreferencesSchema>;

export const PreferencesGetPayloadSchema = z.object({});

export const PreferencesSetPayloadSchema = z
  .object({
    model: AGENT_MODEL_ENUM.optional(),
    reasoningEffort: REASONING_EFFORT_ENUM.optional(),
    usageBudgetFraction: z.union([BUDGET_FRACTION, z.null()]).optional(),
    explainWithModel: z.boolean().optional(),
    agentBackend: z.enum(AGENT_BACKEND_OPTIONS).optional(),
    jevClient: z.enum(JEV_CLIENT_OPTIONS).optional(),
  })
  .refine(
    (patch) =>
      patch.model !== undefined ||
      patch.reasoningEffort !== undefined ||
      patch.usageBudgetFraction !== undefined ||
      patch.explainWithModel !== undefined ||
      patch.agentBackend !== undefined ||
      patch.jevClient !== undefined,
    { message: "at least one preference must be set" },
  );

export type PreferencesSetPayload = z.infer<typeof PreferencesSetPayloadSchema>;

/** PreferencesView: the stored preferences plus main's read-only narrator availability. */
export const PreferencesUpdatedPayloadSchema = AgentPreferencesSchema.extend({
  narratorAvailability: z.enum(NARRATOR_AVAILABILITY).optional(),
  agentBackendOverride: z.string().max(32).optional(),
  jevClientOverride: z.string().max(32).optional(),
});

export type PreferencesUpdatedPayload = z.infer<
  typeof PreferencesUpdatedPayloadSchema
>;

// Read-only trace viewer requests (R5). Responses: trace:listSessions ->
// { sessions: TraceSessionSummary[] }, trace:rows -> TraceRowsPage,
// trace:payloads -> { rows: TraceRow[] } (types from @jevcode/contracts).
export const TraceListSessionsPayloadSchema = z.object({
  repoId: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  limit: z.number().int().positive().max(TRACE_LIST_SESSIONS_MAX).optional(),
});

export const TraceRowsPayloadSchema = z.object({
  sessionId: z.string().min(1),
  afterSeq: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().max(TRACE_ROWS_PAGE_MAX).optional(),
});

export const TracePayloadsPayloadSchema = z.object({
  sessionId: z.string().min(1),
  seqs: z.array(z.number().int().positive()).min(1).max(TRACE_PAYLOADS_MAX),
});

// Trace window (spec §5.4, M5). trace:open is main-window only; trace:requestChanges
// is trace-window only (main/trace-allowlist.ts). Both respond with nothing.
export const TRACE_NOTE_MAX_CHARS = 8_000;

/** Spec §7.8 stable-id pattern for the selected step, unit or decision. */
export const TraceStableIdSchema = z.string().regex(/^(step:\d+|unit:.+|decision:.+)$/s);

export const TraceOpenPayloadSchema = z.object({ sessionId: z.string().min(1) });

export const TraceRequestChangesPayloadSchema = z.object({
  sessionId: z.string().min(1),
  selected: TraceStableIdSchema,
  text: z.string().min(1).max(TRACE_NOTE_MAX_CHARS),
});

export type TraceRequestChangesPayload = z.infer<typeof TraceRequestChangesPayloadSchema>;

/** main → main renderer: append to the composer draft; never sent as an instruction (spec §8.5). */
export const ComposerPrefillPayloadSchema = z.object({
  sessionId: z.string().min(1),
  text: z.string().min(1).max(TRACE_NOTE_MAX_CHARS),
});

export type ComposerPrefillPayload = z.infer<typeof ComposerPrefillPayloadSchema>;

const API_KEY_NAME_ENUM = z.enum(API_KEY_NAMES);
export const SecretsStatusPayloadSchema = z.object({}).strict();
/** Shape only; main trims and validates the value (no echo, Task 1's normalizeKeyValue). */
export const SecretsSetPayloadSchema = z.object({ name: API_KEY_NAME_ENUM, value: z.string().max(API_KEY_MAX_LENGTH * 4) }).strict();
export const SecretsRemovePayloadSchema = z.object({ name: API_KEY_NAME_ENUM }).strict();
export const SecretsTestPayloadSchema = z.object({ name: z.literal("ANTHROPIC_API_KEY") }).strict();
export const KeyStatusSchema = z
  .object({
    name: API_KEY_NAME_ENUM,
    set: z.boolean(),
    source: z.enum(["app", "env", "none"]),
    last4: z.string().max(4).nullable(),
    envAlsoSet: z.boolean(),
    unreadable: z.boolean(),
  })
  .strict();
export const SecretsViewSchema = z.object({ canSave: z.boolean(), fileUnreadable: z.boolean(), keys: z.array(KeyStatusSchema) }).strict();

/**
 * Desktop-side extension of the contracts session:state payload. baselineMissing: Git could not be read before a turn
 * of the agent, so the person's own earlier edits may be among the changes shown. finishing: the agent has ended its
 * turn and its last edits are still being read; the state turns completed or failed once they are.
 */
export const SessionStatePayloadSchema = ContractSessionStatePayloadSchema.extend({
  baselineMissing: z.boolean().optional(),
  finishing: z.boolean().optional(),
});

export type SessionStatePayload = z.infer<typeof SessionStatePayloadSchema>;

/**
 * Desktop-side extension of the contracts agent:instructionState payload. mayHaveRun: the agent, or the app, stopped
 * after this one was sent and before the agent reported its turn. Nothing sends it again by itself, and the person
 * decides.
 */
export const AgentInstructionStatePayloadSchema = ContractInstructionStatePayloadSchema.extend({
  pending: z.array(
    ContractInstructionStatePayloadSchema.shape.pending.element.extend({ mayHaveRun: z.boolean().optional() }),
  ),
});

export type AgentInstructionStatePayload = z.infer<typeof AgentInstructionStatePayloadSchema>;

/**
 * session:selected: everything the window needs to draw the session it now shows. Later session:state and
 * agent:instructionState pushes only update it, so the window has nothing to wait for and nothing to miss.
 */
export const SessionSelectedPayloadSchema = SessionStatePayloadSchema.extend({
  pending: AgentInstructionStatePayloadSchema.shape.pending,
});

export type SessionSelectedPayload = z.infer<typeof SessionSelectedPayloadSchema>;

export const localToMain = {
  [RendererToMainChannels.sessionStart]: SessionStartPayloadSchema,
  [RendererToMainLocalChannels.repoBrowse]: RepoBrowsePayloadSchema,
  [RendererToMainLocalChannels.repoListRecent]: RepoListRecentPayloadSchema,
  [RendererToMainLocalChannels.repoListSessions]: RepoListSessionsPayloadSchema,
  [RendererToMainLocalChannels.sessionSwitch]: SessionSwitchPayloadSchema,
  [RendererToMainLocalChannels.sessionNew]: SessionNewPayloadSchema,
  [RendererToMainLocalChannels.terminalGetScrollback]:
    TerminalGetScrollbackPayloadSchema,
  [RendererToMainLocalChannels.debugListTelemetry]:
    DebugListTelemetryPayloadSchema,
  [RendererToMainLocalChannels.debugListEvents]: DebugListEventsPayloadSchema,
  [RendererToMainLocalChannels.debugListJevDecisions]:
    DebugListJevDecisionsPayloadSchema,
  [RendererToMainLocalChannels.debugListNarratorCalls]:
    DebugListNarratorCallsPayloadSchema,
  [RendererToMainLocalChannels.preferencesGet]: PreferencesGetPayloadSchema,
  [RendererToMainLocalChannels.preferencesSet]: PreferencesSetPayloadSchema,
  [RendererToMainLocalChannels.traceListSessions]: TraceListSessionsPayloadSchema,
  [RendererToMainLocalChannels.traceRows]: TraceRowsPayloadSchema,
  [RendererToMainLocalChannels.tracePayloads]: TracePayloadsPayloadSchema,
  [RendererToMainLocalChannels.traceOpen]: TraceOpenPayloadSchema,
  [RendererToMainLocalChannels.traceRequestChanges]: TraceRequestChangesPayloadSchema,
  [RendererToMainLocalChannels.secretsStatus]: SecretsStatusPayloadSchema,
  [RendererToMainLocalChannels.secretsSet]: SecretsSetPayloadSchema,
  [RendererToMainLocalChannels.secretsRemove]: SecretsRemovePayloadSchema,
  [RendererToMainLocalChannels.secretsTest]: SecretsTestPayloadSchema,
} as const;

export const localFromMain = {
  [MainToRendererChannels.agentInstructionState]: AgentInstructionStatePayloadSchema,
  [MainToRendererChannels.sessionState]: SessionStatePayloadSchema,
  [MainToRendererLocalChannels.recentRepos]: RecentReposPayloadSchema,
  [MainToRendererLocalChannels.repoSessions]: RepoSessionsPayloadSchema,
  [MainToRendererLocalChannels.sessionSelected]: SessionSelectedPayloadSchema,
  [MainToRendererLocalChannels.debugTelemetry]: DebugTelemetryPayloadSchema,
  [MainToRendererLocalChannels.preferencesUpdated]:
    PreferencesUpdatedPayloadSchema,
  [MainToRendererLocalChannels.composerPrefill]: ComposerPrefillPayloadSchema,
  [MainToRendererLocalChannels.secretsUpdated]: SecretsViewSchema,
} as const;
