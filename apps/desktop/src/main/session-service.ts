import { nowIso } from "@jevcode/contracts";
import type { AgentState } from "@jevcode/contracts";
import type { JevcodeDb } from "@jevcode/storage";

import { IpcError } from "../shared/errors.js";
import type { SessionStatePayload } from "../shared/local-channels.js";

/** The telemetry row that says a turn started without a baseline (EvidenceSession.begin). */
export const BASELINE_MISSING = "evidence_baseline_missing";

/** What only the running app knows about a session; the rest of its state is read from the database. */
export interface LiveSessionView {
  /** PipelineRuntime.isResumable: whether Continue, Resume or a decision answer can reach the session's agent. */
  resumable: boolean;
  agentThreadId?: string | null;
  /**
   * The session's change units when the caller already holds them (the pipeline's unit store). Otherwise the counts
   * come from SQL COUNT(*): session:switch must not read and parse every unit and decision of the session it opens
   * (final review B M-3: 32 ms per listChangeUnits at 2,937 units).
   */
  changeUnitCount?: number;
  /** Whether a turn of the session started without a baseline, when the caller knows. Otherwise the database says. */
  baselineMissing?: boolean;
  /** The agent has ended its turn and its last edits are still being read, so the stored state is not the end yet. */
  finishing?: boolean;
}

export function buildSessionState(
  db: JevcodeDb,
  sessionId: string,
  live: LiveSessionView,
): SessionStatePayload {
  const session = db.getSession(sessionId);
  if (!session) {
    throw new IpcError("UNKNOWN_SESSION", `no session with id ${sessionId}`);
  }
  return {
    sessionId,
    state: session.state,
    prompt: session.prompt,
    startedAt: session.startedAt,
    ...(session.endedAt !== null ? { endedAt: session.endedAt } : {}),
    changeUnitCount: live.changeUnitCount ?? db.getChangeUnitCount(sessionId),
    decisionCount: db.getDecisionCount(sessionId),
    openDecisionCount: db.getOpenDecisionCount(sessionId),
    resumable: live.resumable,
    ...((live.baselineMissing ?? db.hasTelemetry(sessionId, BASELINE_MISSING)) ? { baselineMissing: true } : {}),
    ...(live.finishing === true ? { finishing: true } : {}),
    ...(live.agentThreadId !== undefined && live.agentThreadId !== null
      ? { agentThreadId: live.agentThreadId }
      : {}),
    ts: nowIso(),
  };
}

/**
 * Stores the task on a draft session, which makes it a started one: a second start of the same draft is refused. The
 * task's start time is now, not when the repo was opened.
 */
export function startSession(db: JevcodeDb, sessionId: string, prompt: string): void {
  const session = db.getSession(sessionId);
  if (session?.prompt !== "" || session.state !== "starting") {
    throw new IpcError("NO_ACTIVE_SESSION", `session ${sessionId} already has a task. Open a new task instead.`);
  }
  db.setSessionPrompt(session.id, prompt);
  db.setSessionState(session.id, "starting");
}

/** The database side of a stop, for a session the runtime may not hold. */
export function stopSession(db: JevcodeDb, sessionId: string): void {
  const session = db.getSession(sessionId);
  if (!session) {
    throw new IpcError("UNKNOWN_SESSION", `no session with id ${sessionId}`);
  }
  if (session.state === "failed" || session.state === "completed") {
    // A session that already ended keeps its terminal state and its end time.
    db.setSessionEnded(sessionId);
    return;
  }
  // D10: stop pauses a live session: no endedAt, and the execution claim is
  // kept for the boot sweep's 24 h window.
  db.setSessionState(sessionId, "paused");
}

export function setSessionAgentState(
  db: JevcodeDb,
  sessionId: string,
  state: AgentState,
): void {
  db.setSessionState(sessionId, state);
}

/**
 * Ownership check for agent/terminal/session channels: the renderer may
 * address any sessionId, but main must only act on sessions that belong to
 * the currently open repo.
 */
export function assertSessionInOpenRepo(
  db: JevcodeDb,
  sessionId: string,
  openRepoId: string | null | undefined,
): { sessionId: string; repoId: string } {
  const session = db.getSession(sessionId);
  if (!session) {
    throw new IpcError("UNKNOWN_SESSION", `no session with id ${sessionId}`);
  }
  if (
    openRepoId === null ||
    openRepoId === undefined ||
    session.repoId !== openRepoId
  ) {
    throw new IpcError(
      "NO_ACTIVE_SESSION",
      `session ${sessionId} does not belong to the open repo`,
    );
  }
  return { sessionId, repoId: session.repoId };
}
