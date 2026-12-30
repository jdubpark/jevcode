import type { AgentState } from "@jevcode/contracts";
import type { JevcodeDb } from "@jevcode/storage";

export const STALE_CLAIM_MS = 24 * 60 * 60 * 1000;

export interface SweptSession {
  sessionId: string;
  fromState: AgentState;
  reason: "running_at_boot" | "stale_claim" | "missing_claim";
}

const SWEEP_STATES: readonly AgentState[] = [
  "starting",
  "running",
  "paused",
  "waiting_decision",
];

/**
 * Crash recovery: at boot, no agent process holds any session. A session in
 * "running" state therefore never survived the restart and is failed
 * unconditionally, and so is a "starting" session that holds an execution
 * claim: its agent was launched and died before its first turn was recorded.
 * A "starting" session with no claim is a repository's draft session, which
 * was opened and never given a task; it is left alone. "paused" and
 * "waiting_decision" sessions are interrupted states; they keep their state
 * while their execution claim is fresh (< 24h) and are failed when the claim
 * is missing or stale. A kept session can be read but not continued: the
 * codex thread id lives only in the running app's memory (SPEC §3.1), so the
 * window offers a new task instead of Resume. Queued instructions that an
 * earlier version left waiting although they ran are flagged as well.
 */
export function sweepStaleSessions(
  db: JevcodeDb,
  now: Date | string,
): SweptSession[] {
  const nowMs = typeof now === "string" ? Date.parse(now) : now.getTime();
  if (Number.isNaN(nowMs)) {
    throw new TypeError(`sweepStaleSessions: invalid now value ${String(now)}`);
  }
  db.flagInstructionsThatRan();
  const swept: SweptSession[] = [];
  for (const session of db.listSessionsByStates([...SWEEP_STATES])) {
    let reason: SweptSession["reason"] | null = null;
    const claim = session.executionClaimTs;
    const claimed = claim !== null && claim !== "";
    if (session.state === "starting") {
      if (claimed) reason = "running_at_boot";
    } else if (session.state === "running") {
      reason = "running_at_boot";
    } else {
      if (!claimed) {
        reason = "missing_claim";
      } else {
        const claimMs = Date.parse(claim);
        if (Number.isNaN(claimMs) || nowMs - claimMs >= STALE_CLAIM_MS) {
          reason = "stale_claim";
        }
      }
    }
    if (reason !== null) {
      db.setSessionState(session.id, "failed");
      db.setExecutionClaim(session.id, null);
      swept.push({ sessionId: session.id, fromState: session.state, reason });
    }
  }
  return swept;
}
