import { testRunOutcome } from "@jevcode/contracts";

import { normalizeCommand } from "./format.js";
import { clampMeta, READ_TOOL, severityRank } from "./registry.js";
import {
  PROBLEM_KINDS,
  type Chapter,
  type Gap,
  type NoiseReason,
  type ProblemKind,
  type Step,
  type Turn,
} from "./types.js";

// Problems are orthogonal to kind; noise is never set on a step with a problem or a finding (R10).

function isRun(step: Step): boolean {
  return step.kind === "command" || step.kind === "test" || step.kind === "check";
}

/** The run ran no test, so it says nothing about an earlier result. */
export function ranNoTest(step: Step): boolean {
  return step.tests !== undefined && testRunOutcome({ ...step.tests, exitCode: step.command?.exitCode ?? undefined }) === "skipped";
}

/** normalizeCommand memo: runs are compared on every finalize. Bounded. */
const normalized = new Map<string, string>();

function commandKey(command: string): string {
  let key = normalized.get(command);
  if (key === undefined) {
    if (normalized.size >= 4_096) normalized.clear();
    key = normalizeCommand(command);
    normalized.set(command, key);
  }
  return key;
}

/** Which command a run ran: the runtime's id for it, or its text on a row stored without one. */
export function runKey(step: Step): string {
  return step.command?.commandId ?? commandKey(step.target ?? step.id);
}

/**
 * Whether a run takes the place of the earlier result of its command. Only a settled one does, so one that is still
 * going, was cut off or ran no test changes nothing. A settled one without a test result says nothing about tests
 * that ran before it, except that they no longer pass when it failed.
 */
export function replacesRun(run: Step, earlier: Step | undefined): boolean {
  if (run.status !== "failed" && run.status !== "ok") return false;
  return run.tests !== undefined || earlier?.tests === undefined || (run.status === "failed" && earlier.status === "ok");
}

/** Equal, or one path ends with the other at a segment boundary (a runner may report absolute paths). */
function samePath(a: string, b: string): boolean {
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/** True when a chapter owns a test or check run's outcome: its files hold a failing test's file, or
 *  the run names no failing file and the chapter's unit failed (spec §6.7 "Finding chapters"). Every
 *  unit that a failing run covers is failed, so the unit's status alone does not make it the owner. */
export function ownsRunOutcome(chapter: Pick<Chapter, "status" | "files">, run: Step): boolean {
  const failures = run.tests?.failures ?? [];
  if (failures.length === 0) return chapter.status === "failed";
  return chapter.files.some((file) => failures.some((failure) => samePath(file, failure.file)));
}

/** A guardrail step with a warning or critical clamp (CLAMP_META; unknown ids are info). Only these
 *  anchor a guardrail_clamp finding; an info-only step is pipeline noise. */
export function hasSevereClamp(step: Step): boolean {
  return (step.guardrail?.clampIds ?? []).some((id) => severityRank(clampMeta(id).severity) >= severityRank("warning"));
}

/** A guardrail step with a critical clamp: the rule blocked something. Only these carry the
 *  guardrail problem, so a warning clamp keeps its finding but never paints red (spec §7.12). */
export function hasBlockingClamp(step: Step): boolean {
  return (step.guardrail?.clampIds ?? []).some((id) => clampMeta(id).severity === "critical");
}

/** Rule-derived problems of one step. claim_contradicted comes from the claim_contradicted signal. */
export function problemsOf(step: Step): ProblemKind[] {
  const found = new Set<ProblemKind>();
  const exitCode = step.command?.exitCode;
  if (isRun(step) && exitCode !== null && exitCode !== undefined && exitCode > 0) found.add("exit_nonzero");
  if (step.tests !== undefined && step.tests.failed > 0) found.add("tests_failed");
  if (step.kind === "lifecycle" && step.status === "failed") found.add("agent_failed");
  if (step.command?.destructivePattern !== undefined) found.add("destructive");
  if (step.kind === "guardrail" && hasBlockingClamp(step)) found.add("guardrail");
  if (step.problems.includes("claim_contradicted")) found.add("claim_contradicted");
  return PROBLEM_KINDS.filter((kind) => found.has(kind));
}

/** A turn is closed when it ended, a later turn exists, or the session is not live. */
export function isTurnClosed(turn: Turn, lastTurnIndex: number, live: boolean): boolean {
  return !live || turn.index < lastTurnIndex || turn.outcome === "completed" || turn.outcome === "failed" || turn.outcome === "interrupted";
}

/** missing_evidence of one step of a closed turn (spec §6.6): a finished test run with no
 *  test_result, or an agent edit claim with no repo fact by the end of its turn. The claim's step
 *  status becomes unknown (unknownStatus). */
export function missingEvidence(step: Step): { gap: Gap; unknownStatus: boolean } | null {
  if (step.kind === "test" && step.endTs !== null && step.tests === undefined) {
    return {
      gap: {
        kind: "missing_evidence",
        atSeq: step.firstSeq,
        message: `${step.target ?? "test run"} finished but no test result was recorded`,
      },
      unknownStatus: false,
    };
  }
  if (step.kind === "edit" && step.edit !== undefined && step.edit.claimed && !step.edit.observed) {
    return {
      gap: {
        kind: "missing_evidence",
        atSeq: step.firstSeq,
        message: `the agent reported a change to ${step.edit.path} but no repository change was observed`,
      },
      unknownStatus: true,
    };
  }
  return null;
}

export interface NoiseContext {
  /** duplicate_poll edit steps. */
  duplicates: ReadonlySet<string>;
}

export function noiseOf(step: Step, context: NoiseContext, lastRuns: ReadonlyMap<string, Step>, superseded: ReadonlySet<string>): NoiseReason | null {
  switch (step.kind) {
    case "read":
      return "read";
    case "tool":
      return step.target !== undefined && READ_TOOL.test(step.target) ? "read" : null;
    case "edit": {
      if (context.duplicates.has(step.id)) return "duplicate_poll";
      if (step.edit?.lockfile === true) return "lockfile";
      if (step.edit?.formattingOnly === true) return "formatting";
      if (step.chapterIds.length > 0 && step.chapterIds.every((id) => superseded.has(id))) return "superseded";
      return null;
    }
    case "lifecycle":
      return "lifecycle";
    case "attention":
      // Jev pipeline rows, not agent lifecycle: the spine names them "pipeline events" (spec §6.6).
      return "pipeline";
    case "guardrail":
      // Routine suppress_formatting and suppress_lockfile rows collapse (spec §6.6, §6.7).
      return hasSevereClamp(step) ? null : "pipeline";
    case "test":
    case "check": {
      if (step.status !== "ok" || step.target === undefined) return null;
      const last = lastRuns.get(runKey(step));
      return last !== undefined && last.id !== step.id ? "passing_test" : null;
    }
    default:
      return null;
  }
}
