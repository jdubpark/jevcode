import {
  matchDestructive,
  testRunStopped,
  type EvidenceFact,
  type TraceRow,
  type ValidationResult,
} from "@jevcode/contracts";

import {
  addRowToStep,
  createStep,
  currentTurn,
  setKind,
  touchTurn,
  type FoldState,
  type RowContext,
  type StepDraft,
  type TurnDraft,
} from "./fold-state.js";
import { editTotals, normalizeCommand, truncateMiddle } from "./format.js";
import { commandKind } from "./registry.js";
import { fileStableId, type DiffState, type Entity, type Step, type UnitStableId } from "./types.js";

type CallFact = Extract<EvidenceFact, { type: "command_executed" | "test_result" }>;
type PathFact = Extract<EvidenceFact, { type: "git_hunk" | "file_changed" | "symbol_delta" }>;
type HunkFact = Extract<EvidenceFact, { type: "git_hunk" }>;

const MAX_FAILURES = 20;

function testKind(command: string): "check" | "test" {
  return commandKind(command) === "check" ? "check" : "test";
}

/** The step a command_executed or test_result belongs to: by sourceCallId (observed), else the
 *  latest same-command step in the turn (inferred), else a new repo step. */
function attachCall(state: FoldState, turn: TurnDraft, ctx: RowContext, fact: CallFact): StepDraft {
  const normalized = normalizeCommand(fact.command);
  if (fact.sourceCallId !== undefined) {
    const byCall = state.stepsByCallId.get(fact.sourceCallId);
    if (byCall !== undefined) return byCall;
  }
  const byCommand = turn.commands.get(normalized);
  if (byCommand !== undefined) {
    byCommand.provenance = "inferred";
    return byCommand;
  }
  const kind = fact.type === "test_result" ? testKind(fact.command) : commandKind(fact.command);
  const step = createStep(state, turn, ctx, {
    kind,
    source: fact.type,
    status: "ok",
    actor: "repo",
    target: fact.command,
  });
  const pattern = matchDestructive(fact.command);
  step.command = {
    command: fact.command,
    exitCode: fact.type === "command_executed" ? fact.exitCode : null,
    ...(fact.commandId !== undefined ? { commandId: fact.commandId } : {}),
    ...(pattern !== null ? { destructivePattern: pattern.name } : {}),
  };
  turn.commands.set(normalized, step);
  return step;
}

function foldCallFact(state: FoldState, turn: TurnDraft, ctx: RowContext, fact: CallFact): void {
  const step = attachCall(state, turn, ctx, fact);
  if (step.seqs[0] !== ctx.seq) addRowToStep(state, step, ctx, true);
  else step.evidenceSeqs.push(ctx.seq);
  state.evidence.stepByEvidenceSeq.set(ctx.seq, step);
  if (fact.commandFailed && step.command !== undefined) step.command.commandFailed = true;
  if (fact.type !== "test_result") return;
  state.capabilities.add("test_results");
  if (testRunStopped(fact) && step.command !== undefined) step.command.testsStopped = true;
  else step.tests = {
    runner: fact.runner,
    passed: fact.passed,
    // Results stored before 2026-12-30 can list failures and still count none.
    failed: fact.failed || fact.failures.length,
    skipped: fact.skipped,
    failures: fact.failures.slice(0, MAX_FAILURES).map((failure) => ({
      file: failure.file,
      testName: failure.testName,
      message: failure.message,
    })),
    resultSeq: ctx.seq,
  };
  // The run's exit code, when no command row gave one.
  if (fact.exitCode !== undefined && step.command !== undefined && (step.command.exitCode ?? -1) < 0) {
    step.command.exitCode = fact.exitCode;
  }
  setKind(state, step, testKind(fact.command));
  state.evidence.testRunByKey.set(`${normalizeCommand(fact.command)}\u0000${fact.ts}`, step);
}

function pathOf(fact: PathFact): string {
  return fact.type === "git_hunk" ? fact.file : fact.path;
}

function hunkKey(fact: HunkFact): string {
  return fact.diff !== undefined ? fact.diff.hash : `${fact.added}:${fact.removed}`;
}

function diffState(fact: HunkFact): DiffState {
  const diff = fact.diff;
  if (diff === undefined) return "none";
  if (diff.withheld === "secret_path") return "withheld_secret";
  if (diff.withheld === "not_captured" || diff.text === undefined) return "not_captured";
  return diff.truncated ? "truncated" : "text";
}

function createRepoEditStep(state: FoldState, turn: TurnDraft, ctx: RowContext, fact: PathFact): StepDraft {
  const path = pathOf(fact);
  const step = createStep(state, turn, ctx, {
    kind: "edit",
    source: fact.type,
    status: "ok",
    actor: "repo",
    target: path,
  });
  step.edit = {
    path,
    added: 0,
    removed: 0,
    claimed: false,
    observed: true,
    diff: "none",
    lockfile: false,
    formattingOnly: false,
  };
  step.evidenceSeqs.push(ctx.seq);
  return step;
}

function applyHunk(step: StepDraft, ctx: RowContext, fact: HunkFact): void {
  if (step.edit === undefined) return;
  step.edit.added = fact.added;
  step.edit.removed = fact.removed;
  if (fact.sessionTotal === undefined) delete step.edit.sessionTotal;
  else step.edit.sessionTotal = fact.sessionTotal;
  step.edit.lockfile = step.edit.lockfile || fact.isLockfile;
  step.edit.formattingOnly = fact.isFormattingOnly;
  step.edit.diffSeq = ctx.seq;
  step.edit.diff = diffState(fact);
}

/** Repo facts for a path join the path's latest edit step in the turn; a git_hunk with new
 *  content after that step already holds one starts a new step; an identical git_hunk is a
 *  duplicate_poll step of its own. */
function foldPathFact(state: FoldState, turn: TurnDraft, ctx: RowContext, fact: PathFact): void {
  const path = pathOf(fact);
  const evidence = state.evidence;
  if (fact.type === "git_hunk") {
    const key = hunkKey(fact);
    if (evidence.lastHunkKey.get(path) === key) {
      const duplicate = createRepoEditStep(state, turn, ctx, fact);
      applyHunk(duplicate, ctx, fact);
      evidence.duplicates.add(duplicate.id);
      evidence.stepByEvidenceSeq.set(ctx.seq, duplicate);
      return;
    }
    evidence.lastHunkKey.set(path, key);
    let step = turn.edits.get(path);
    if (step === undefined || evidence.hunkKeyByStep.has(step.id)) {
      step = createRepoEditStep(state, turn, ctx, fact);
      turn.edits.set(path, step);
    } else {
      addRowToStep(state, step, ctx, true);
    }
    evidence.hunkKeyByStep.set(step.id, key);
    applyHunk(step, ctx, fact);
    if (step.edit !== undefined) step.edit.observed = true;
    evidence.stepByEvidenceSeq.set(ctx.seq, step);
    return;
  }
  let step = turn.edits.get(path);
  if (step === undefined) {
    step = createRepoEditStep(state, turn, ctx, fact);
    turn.edits.set(path, step);
  } else {
    addRowToStep(state, step, ctx, true);
  }
  if (step.edit !== undefined) {
    step.edit.observed = true;
    if (fact.type === "file_changed") step.edit.change = fact.kind;
  }
  evidence.stepByEvidenceSeq.set(ctx.seq, step);
}

function foldPointFact(
  state: FoldState,
  turn: TurnDraft,
  ctx: RowContext,
  fact: Extract<EvidenceFact, { type: "dependency_change" | "revert_detected" }>,
): void {
  if (fact.type === "dependency_change") {
    const names = [
      ...fact.added.map((dependency) => `+${dependency.name}`),
      ...fact.removed.map((dependency) => `−${dependency.name}`),
    ];
    const step = createStep(state, turn, ctx, {
      kind: "dependency",
      source: fact.type,
      status: "info",
      target: fact.manifest,
      label: names.join(" "),
    });
    step.evidenceSeqs.push(ctx.seq);
    state.evidence.stepByEvidenceSeq.set(ctx.seq, step);
    return;
  }
  const step = createStep(state, turn, ctx, {
    kind: "revert",
    source: fact.type,
    status: "info",
    target: fact.files.join(", "),
    label: fact.files.length === 1 ? `Reverted ${fact.files[0] ?? ""}` : `Reverted ${fact.files.length} files`,
  });
  step.evidenceSeqs.push(ctx.seq);
  state.evidence.stepByEvidenceSeq.set(ctx.seq, step);
}

export function foldEvidenceFact(state: FoldState, row: TraceRow, fact: EvidenceFact, ctx: RowContext): void {
  if (row.factId !== undefined) {
    state.capabilities.add("fact_links");
    if (!state.evidence.factSeqById.has(row.factId)) {
      state.evidence.factSeqById.set(row.factId, ctx.seq);
      state.changes.factIds.add(row.factId);
    }
  }
  const turn = currentTurn(state, ctx);
  touchTurn(turn, ctx);
  switch (fact.type) {
    case "command_executed":
    case "test_result":
      foldCallFact(state, turn, ctx, fact);
      break;
    case "git_hunk":
    case "file_changed":
    case "symbol_delta":
      foldPathFact(state, turn, ctx, fact);
      break;
    case "dependency_change":
    case "revert_detected":
      foldPointFact(state, turn, ctx, fact);
      break;
  }
}

/** A validation joins the step holding its test_result (same command and ts), else the latest
 *  step in any turn with the same command. It adds evidence; test counts come from test_result. */
export function foldValidation(state: FoldState, validation: ValidationResult, ctx: RowContext): void {
  const evidence = state.evidence;
  if (!evidence.validationSeqById.has(validation.id)) {
    evidence.validationSeqById.set(validation.id, ctx.seq);
    state.changes.validationIds.add(validation.id);
  }
  const normalized = normalizeCommand(validation.command);
  let step = evidence.testRunByKey.get(`${normalized}\u0000${validation.ts}`);
  for (let index = state.turns.length - 1; step === undefined && index >= 0; index -= 1) {
    step = state.turns[index]?.commands.get(normalized);
  }
  if (step === undefined) return;
  addRowToStep(state, step, ctx, true);
  evidence.stepByEvidenceSeq.set(ctx.seq, step);
  if (validation.kind !== "test" && step.kind !== "check") setKind(state, step, "check");
}

/** The file entity of one path (files only in v1), from the path's edit steps in seq order and the
 *  ids of the chapters whose files list it. added/removed count from the session's base commit (editTotals);
 *  duplicate_poll steps are left out of stepIds. */
export function buildEntity(
  path: string,
  edits: readonly Step[],
  duplicates: ReadonlySet<string>,
  chapterIds: UnitStableId[],
): Entity {
  const entity: Entity = {
    id: fileStableId(path),
    kind: "file",
    path,
    label: truncateMiddle(path, 48),
    ...editTotals(edits.filter((step) => !duplicates.has(step.id))),
    claimed: false,
    observed: false,
    stepIds: [],
    chapterIds,
  };
  for (const step of edits) {
    const edit = step.edit;
    if (edit === undefined) continue;
    entity.claimed = entity.claimed || edit.claimed;
    entity.observed = entity.observed || edit.observed;
    if (duplicates.has(step.id)) continue;
    entity.stepIds.push(step.id);
  }
  return entity;
}
