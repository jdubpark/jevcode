import { lstat, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { assertLogCount, MAX_ACTIVITY_LOGS } from "./activity.js";
import { CANCELLED, generateBrief, nothingSpent, unstableSections, type Writer } from "./brief.js";
import { assertContextUnchanged, collectRepository, hashesOf, quotedChanges, repositoryRoot, type RepoContext } from "./collect.js";
import type { AutoConfig } from "./config.js";
import { recordFailure, recordSuccess } from "./health.js";
import { isTestPath } from "@jevcode/codebase-map";
import { clean, git, hash, NESTED_ENV, readSource } from "./io.js";
import { heuristicGate, jevGate, type GateJudgment, type GateSignals, type JevTransport } from "./jev.js";
import { acquireLock, type Lock } from "./lock.js";
import { appendLedger, calibrate, churn, foldWriterUsage, newId, readLedger, readTuning, saveTuning, type Decision, type Run } from "./learning.js";
import { buildPrompt, SECTIONS } from "./prompt.js";
import { changesSince, checkpointOf, inheritCheckpoint, previousContext, readCheckpoint, renderedPath, resolveStateDirectory, saveCheckpoint, type Checkpoint } from "./state.js";
import { leaveTrigger, logCount, takeTriggers, triggerOf, waitingTriggers, type Trigger } from "./trigger.js";

const MIN_ACTIVITY_BYTES = 2048;

export interface AutoOptions {
  repo: string;
  logs: string[];
  session: string | null;
  /** host: requested by a session host for one of its sessions. */
  trigger: "hook" | "manual" | "host";
  /** Explicitly scoped activity (bounded JSONL), such as a host's recorded chat for one session. */
  activityText?: string;
  /** Compare with this revision instead of the configured base. */
  base?: string;
  dryRun: boolean;
  stateDir: string;
  config: AutoConfig;
  judge: JevTransport | null;
  writers: Writer[];
  log: (message: string) => void;
  /** Stops the writer; the run is recorded as cancelled and does not count as a failure. */
  signal?: AbortSignal;
  now?: () => Date;
  /** How often the checkout is polled for changes while the writer runs (default 15 s). */
  watchMs?: number;
}
/** base: the commit that the requested base names. */
export interface AutoOutcome { action: "skip" | "run" | "coalesced" | "disabled" | "failed"; reason: string; judgment?: GateJudgment; briefPath?: string; repo?: string; directory?: string; base?: string; usage?: { providerId: string; modelId: string; tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number } } }

/** activity: transcript sizes at the last check; briefActivity: sizes when the last brief was written. */
/** marks/briefMarks: the last stdin activity record seen at the last check and at the last brief, per session. */
const AutoStateSchema = z.object({
  quickKey: z.string().nullable(), activity: z.record(z.number()), briefActivity: z.record(z.number()).default({}),
  marks: z.record(z.string()).default({}), briefMarks: z.record(z.string()).default({}),
  // generatedAt of the brief that was stored at the last check. Another one may replace it without a check.
  brief: z.string().nullable().default(null),
});
type AutoState = z.infer<typeof AutoStateSchema>;
const SUPERSEDED = "Briefing cancelled, because another run took over this checkout; no successful checkpoint was saved.";
const autoBase = (directory: string, repo: string): string => path.join(directory, hash(repo));

async function readAutoState(directory: string, repo: string): Promise<AutoState> {
  try { return AutoStateSchema.parse(JSON.parse(await readFile(`${autoBase(directory, repo)}.auto.json`, "utf8"))); }
  catch { return { quickKey: null, activity: {}, briefActivity: {}, marks: {}, briefMarks: {}, brief: null }; }
}
async function saveAutoState(directory: string, repo: string, state: AutoState): Promise<void> {
  const target = `${autoBase(directory, repo)}.auto.json`;
  await writeFile(`${target}.${process.pid}.tmp`, JSON.stringify(state), { mode: 0o600 });
  await rename(`${target}.${process.pid}.tmp`, target);
}

/** Where the lock is a lease, its owner renews it, so this only bounds how long a dead or suspended run keeps others out. */
const LEASE_MS = 5 * 60_000;

interface CheckoutLock extends Lock {
  /** Ends a pass. Returns the triggers that arrived meanwhile: with any, the lock is kept (or taken again) for one more pass. */
  again(): Promise<Trigger[]>;
}

/** One automatic run per checkout. A trigger that finds another run waits for the re-check of that one. */
async function acquire(directory: string, repo: string, trigger: Trigger): Promise<CheckoutLock | null> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const base = autoBase(directory, repo);
  const file = `${base}.auto.lock`;
  const first = await acquireLock(file, LEASE_MS);
  if (first === null) {
    await leaveTrigger(base, trigger);
    return null;
  }
  let lock = first;
  return {
    held: () => lock.held(), get lost() { return lock.lost; }, release: () => lock.release(),
    async again() {
      // A lock that was lost is given up first, because another run has it.
      const waiting = await lock.held() ? await takeTriggers(base) : [];
      if (waiting.length > 0) return waiting;
      await lock.release();
      // A trigger left between the check and the release would otherwise be lost.
      if ((await waitingTriggers(base)).length === 0) return [];
      const next = await acquireLock(file, LEASE_MS);
      if (next === null) return [];
      lock = next;
      return takeTriggers(base);
    },
  };
}

/** HEAD, status and the size, mtime and executable bit of dirty paths: detects "nothing changed" without scanning the repository. */
async function quickKey(repo: string): Promise<string> {
  const head = await git(repo, ["rev-parse", "--verify", "HEAD"]).catch(() => "");
  const status = await git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const stats = await Promise.all(status.split("\0").filter((entry) => entry.length > 3).map(async (entry) => {
    const info = await lstat(path.join(repo, entry.slice(3))).catch(() => null);
    return info ? `${entry}:${info.size}:${info.mtimeMs}${info.isFile() && info.mode & 0o100 ? ":x" : ""}` : entry;
  }));
  return hash(head + "\0" + stats.join("\0"));
}

async function resolveBase(repo: string, setting: string): Promise<string | undefined> {
  if (setting === "head") return undefined;
  if (setting !== "merge-base") return setting;
  const upstream = await git(repo, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]).then((ref) => ref.trim(), () => "");
  const head = await git(repo, ["rev-parse", "--verify", "HEAD"]).then((value) => value.trim(), () => null);
  if (head === null) return undefined;
  for (const candidate of [upstream, "refs/remotes/origin/main", "refs/remotes/origin/master", "refs/heads/main", "refs/heads/master"].filter(Boolean)) {
    const base = await git(repo, ["merge-base", head, candidate]).then((value) => value.trim(), () => "");
    if (base) return base === head ? undefined : base;
  }
  return undefined;
}

/** Added and removed non-blank lines, compared as multisets: enough to tell a comment from a logic change. */
export function lineChanges(before: string, after: string): { added: string[]; removed: string[] } {
  const lines = (text: string) => text.split("\n").map((line) => line.trimEnd()).filter((line) => line.trim() !== "");
  const minus = (from: string[], other: string[]) => {
    const counts = new Map<string, number>();
    for (const line of other) counts.set(line, (counts.get(line) ?? 0) + 1);
    return from.filter((line) => { const left = counts.get(line) ?? 0; if (left > 0) { counts.set(line, left - 1); return false; } return true; });
  };
  const b = lines(before), a = lines(after);
  return { added: minus(a, b), removed: minus(b, a) };
}

/** Before: the brief's snapshot of dirty files, else the file at the brief's commit; after: the checkout. */
async function changesSinceBrief(repo: string, checkpoint: Checkpoint, changed: string[], removed: string[]): Promise<GateSignals["changes"]> {
  const out: GateSignals["changes"] = [];
  const ordered = [...changed.filter((file) => !isTestPath(file)), ...changed.filter((file) => isTestPath(file))];
  for (const file of ordered.slice(0, 8)) {
    const before = checkpoint.snapshot?.[file] ?? (checkpoint.head ? await git(repo, ["show", `${checkpoint.head}:${file}`]).catch(() => "") : "");
    const after = await readSource(repo, file);
    if (after === null || before.includes("\0")) continue;
    const delta = lineChanges(clean(before, file), clean(after, file));
    out.push({ path: file, added: delta.added.length, removed: delta.removed.length, lines: [...delta.added.slice(0, 4).map((line) => `+ ${line.trim()}`), ...delta.removed.slice(0, 4).map((line) => `- ${line.trim()}`)] });
  }
  for (const file of removed.slice(0, Math.max(0, 8 - out.length))) out.push({ path: file, added: 0, removed: (checkpoint.snapshot?.[file] ?? "").split("\n").length, lines: [] });
  return out;
}

/** `changed` and `removed` are the files that differ from the last brief, or from the base when there is none. */
function gateSignals(context: RepoContext, checkpoint: Checkpoint | null, { changed, removed }: { changed: string[]; removed: string[] }, newActivityBytes: number, now: Date): GateSignals {
  const owner = (file: string) => context.components.filter((component) => component.path === "" || component.path === "." || file === component.path || file.startsWith(component.path + "/"))
    .sort((a, b) => b.path.length - a.path.length)[0];
  const touched = new Map<string, { path: string; changed: number; incoming: number }>();
  for (const file of [...changed, ...removed]) {
    const component = owner(file);
    if (!component) continue;
    const entry = touched.get(component.id) ?? { path: component.path, changed: 0, incoming: component.incoming };
    entry.changed += 1;
    touched.set(component.id, entry);
  }
  return {
    hasCheckpoint: checkpoint !== null, changedSinceBrief: changed, removedSinceBrief: removed,
    touchedComponents: [...touched.values()].sort((a, b) => b.changed - a.changed), componentCount: context.components.length,
    newActivityBytes, recentActivity: context.activity.flatMap((log) => log.records.slice(-8).map((entry) => entry.text)),
    minutesSinceBrief: checkpoint ? (now.getTime() - Date.parse(checkpoint.generatedAt)) / 60_000 : null,
    // An unknown base is not this base, so the change list cannot be carried over.
    baseMoved: checkpoint !== null && checkpoint.base !== context.base,
    previous: checkpoint?.brief ?? null, changes: [],
  };
}

export async function runAuto(input: AutoOptions): Promise<AutoOutcome> {
  if (process.env[NESTED_ENV]) return { action: "skip", reason: "inside a briefing run" };
  assertLogCount(input.logs.length + Number(input.activityText !== undefined));
  // A session may stop before its transcript exists; a missing log is no activity, not a failure.
  const logs = (await Promise.all(input.logs.map(async (file) => (await stat(file).catch(() => null))?.isFile() ? [file] : []))).flat();
  const now = input.now ?? (() => new Date());
  let repo: string;
  try { repo = await repositoryRoot(input.repo); }
  catch { return { action: "disabled", reason: "not a Git checkout" }; }
  if (!input.config.enabled) return { action: "disabled", reason: "automatic briefs are disabled globally", repo };
  const directory = await resolveStateDirectory(input.stateDir, repo);
  const base = input.base === undefined ? undefined : (await git(repo, ["rev-parse", "--verify", "--end-of-options", `${input.base}^{commit}`])).trim();
  const options = { ...input, base };
  const own = triggerOf({ ...input, logs });
  /** What the current pass is for. */
  let triggers = [own];
  const record = async (entry: Decision | Run) => { if (!options.dryRun) await appendLedger(directory, repo, entry); };
  const decision = (action: Decision["action"], reason: string, judge: Decision["judge"], fields: Partial<Decision> = {}): Decision => ({
    kind: "decision", id: newId(), at: now().toISOString(), action, reason, judge, worthwhile: null, scope: null, stale: [],
    signals: { changedFiles: 0, newActivityBytes: 0, minutesSinceBrief: null }, jevUsage: null, quickKey: null, session: triggers[0]?.session ?? null, ...fields,
  });
  const lock = options.dryRun ? null : await acquire(directory, repo, own);
  if (!options.dryRun && lock === null) {
    await record(decision("coalesced", "another automatic brief is running for this checkout; it will re-check", "deterministic"));
    return { action: "coalesced", reason: "another automatic brief is running for this checkout", repo, directory, base };
  }
  let outcome: AutoOutcome = { action: "skip", reason: "not evaluated" };
  try {
    for (let pass = 0; pass < 2; pass += 1) {
      const result = await evaluate(options, triggers, repo, directory, now, record, decision, pass > 0, lock);
      // Report the pass that did something: a re-check that finds nothing new does not hide a written brief.
      if (pass === 0 || result.action !== "skip") outcome = result;
      // After the last pass, a later trigger waits for the next run.
      const waiting = lock === null || pass === 1 || options.signal?.aborted ? [] : await lock.again();
      if (waiting.length === 0) break;
      // This session's own activity is weighed again, in case the first pass did not get to it.
      const both = waiting.some(({ session }) => session !== null && session === own.session) ? waiting : [...waiting, own];
      triggers = logCount(both) > MAX_ACTIVITY_LOGS ? waiting : both;
      options.log("Changes arrived during the run; re-checking once…");
    }
    if (!options.dryRun && outcome.action === "run") await recordSuccess(directory, now());
    if (!options.dryRun && outcome.action === "failed") await recordFailure(directory, outcome.reason, now());
  } catch (error) {
    // An unwritable state directory must not hide the error itself.
    if (!options.dryRun) await recordFailure(directory, error instanceof Error ? error.message : String(error), now()).catch(() => {});
    throw error;
  } finally {
    if (!options.dryRun) {
      await lock?.release();
      const tuning = await readTuning(directory, repo);
      const next = calibrate(tuning, await readLedger(directory, repo), now());
      if (next !== tuning) await saveTuning(directory, repo, next);
    }
  }
  return { ...outcome, repo, directory, base };
}

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;
function age(since: string, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(since)) / 60_000));
  if (minutes < 60) return minutes === 0 ? "just now" : `${minutes} min ago`;
  return minutes < 48 * 60 ? `${Math.round(minutes / 60)} h ago` : `${plural(Math.round(minutes / (24 * 60)), "day")} ago`;
}

/** One line on how far a stored brief can be trusted now. Source is hashed only when the cheap key moved. */
export async function describeStoredBrief(directory: string, checkpoint: Checkpoint, now = new Date()): Promise<string> {
  const { repo } = checkpoint;
  const since = await (async () => {
    if (checkpoint.checkoutKey !== undefined && checkpoint.checkoutKey === await quickKey(repo)) return { changed: (await quotedChanges(repo, checkpoint.quoted ?? {})).length, unknown: 0 };
    const { changed, removed, unknown } = await changesSince(checkpoint, repo);
    return { changed: changed.length + removed.length - unknown.length, unknown: unknown.length };
  })().catch(() => null);
  const state = since === null ? "changes since then are unknown, because the checkout could not be read"
    : since.changed > 0 ? `${plural(since.changed, "source file")} changed since${since.unknown > 0 ? `, and ${since.unknown} more may have` : ""}`
    : since.unknown > 0 ? `${plural(since.unknown, "source file")} may have changed since` : "up to date";
  const last = (await readLedger(directory, repo)).filter((entry) => entry.kind === "run").at(-1);
  return `Written ${age(checkpoint.generatedAt, now)}${checkpoint.inheritedFrom ? ` for another worktree, ${checkpoint.inheritedFrom}` : ""}; ${state}.${last?.ok === false ? " The last refresh failed; jevcode status shows why." : ""}`;
}

/**
 * recheck: a trigger arrived during the previous pass, so its change must not wait out the debounce.
 * lock: null for a dry run. A run that lost it stops and stores no brief.
 */
async function evaluate(options: AutoOptions, triggers: Trigger[], repo: string, directory: string, now: () => Date, record: (entry: Decision | Run) => Promise<void>, decision: (action: Decision["action"], reason: string, judge: Decision["judge"], fields?: Partial<Decision>) => Decision, recheck: boolean, lock: Lock | null): Promise<AutoOutcome> {
  /** Why this pass has to stop, or null while it may go on. */
  const ended = (): string | null => lock?.lost.aborted ? SUPERSEDED : options.signal?.aborted ? CANCELLED : null;
  const state = await readAutoState(directory, repo);
  const key = await quickKey(repo);
  const logs = [...new Set(triggers.flatMap((trigger) => trigger.logs))];
  const sizes = Object.fromEntries(await Promise.all(logs.map(async (file) => [file, (await stat(file).catch(() => null))?.size ?? 0] as const)));
  // A host sends a sliding window, so stdin growth is measured after the last record already seen, per session.
  const streams = triggers.flatMap(({ session, stdin }) => stdin === null ? [] : [{ ...stdin, key: `stdin:${session ?? "default"}` }]);
  const lastMarks = Object.fromEntries(streams.flatMap(({ key, lines }) => lines.slice(-1).map(([mark]) => [key, mark])));
  const grown = (since: Record<string, number>, marks: Record<string, string>) =>
    Object.entries(sizes).reduce((total, [file, size]) => total + Math.max(0, size - (since[file] ?? 0)), 0)
    + streams.flatMap(({ key, lines }) => lines.slice(lines.map(([mark]) => mark).lastIndexOf(marks[key] ?? "") + 1)).reduce((total, [, bytes]) => total + bytes, 0);
  // The cheap skip asks "anything new since the last check?"; the gate weighs everything since the last brief,
  // so activity from skipped turns accumulates the way file changes do.
  const newActivityBytes = grown(state.activity, state.marks);
  const own = await readCheckpoint(directory, repo);
  // generatedAt of the brief that this pass checks or publishes.
  let brief = own?.generatedAt ?? null;
  /** briefedKey: quickKey of the checkout when this pass published a brief. */
  const remember = async (briefedKey?: string) => {
    if (options.dryRun) return;
    const briefed = briefedKey !== undefined;
    await saveAutoState(directory, repo, {
      quickKey: briefedKey ?? key, brief, activity: { ...state.activity, ...sizes }, briefActivity: briefed ? { ...state.briefActivity, ...sizes } : state.briefActivity,
      marks: { ...state.marks, ...lastMarks }, briefMarks: briefed ? { ...state.briefMarks, ...lastMarks } : state.briefMarks,
    });
  };
  const tuning = await readTuning(directory, repo);
  // Timing skips leave the state unseen so the next trigger re-evaluates the same change.
  const skip = async (reason: string, judge: Decision["judge"], fields: Partial<Decision> = {}, seen = true): Promise<AutoOutcome> => {
    await record(decision("skip", reason, judge, { quickKey: key, ...fields }));
    if (seen) await remember();
    return { action: "skip", reason };
  };
  // A brief over another requested base, or an unknown one, answers a different question; it is rebuilt, never handed back.
  // The configured base moves with every push or rebase, so that alone goes through the debounce and the gate.
  const rebuild = own !== null && options.base !== undefined && own.base !== options.base;
  // Unseen, so small turns add up across checks instead of each resetting the baseline.
  if (own && !rebuild && state.quickKey === key && state.brief === own.generatedAt && newActivityBytes < MIN_ACTIVITY_BYTES) return skip("no source or activity change since the last check", "deterministic", {}, false);
  // Back off after a failed run so an unavailable provider is not retried at every agent stop.
  // Provider failures back off. A checkout that moved mid-run is retried on the immediate re-check and
  // once more, then backs off too, so an agent that keeps editing does not pay for a doomed run per stop.
  const runs = (await readLedger(directory, repo, 50)).filter((entry): entry is Run => entry.kind === "run" && entry.error !== CANCELLED && entry.error !== SUPERSEDED);
  const failed = runs.at(-1);
  const moved = (entry: Run | undefined) => entry !== undefined && !entry.ok && /changed during/.test(entry.error ?? "");
  const backOff = failed !== undefined && !failed.ok && (moved(failed) ? !recheck && moved(runs.at(-2)) : true);
  if (failed && backOff && now().getTime() - Date.parse(failed.at) < tuning.debounceMinutes * 60_000) {
    return skip(`the previous automatic brief failed under ${tuning.debounceMinutes} minutes ago`, "deterministic", {}, false);
  }

  const base = options.base ?? await resolveBase(repo, options.config.base);
  const context = await collectRepository({ repo, base, logs, activity: await Promise.all(streams.map(({ read }) => read())), activityTail: true });
  // A new worktree starts from its repository's newest brief.
  const checkpoint = own ?? await inheritCheckpoint(directory, context, { sameBase: options.base !== undefined });
  brief = checkpoint?.generatedAt ?? null;
  /** The last checks before a brief is stored. Returns the quickKey of the checkout that they hold for. */
  const assertCurrent = async (): Promise<string> => {
    // The key is read first: an unchanged context then describes the checkout that the key names.
    const current = await quickKey(repo);
    await assertContextUnchanged(context);
    if (lock !== null && !(await lock.held())) throw new Error(SUPERSEDED);
    if (options.signal?.aborted) throw new Error(CANCELLED);
    return current;
  };
  /** Skips with the brief that was weighed. One from another worktree is stored here first, so that `jevcode show` works. */
  const keep = async (...skipped: Parameters<typeof skip>): Promise<AutoOutcome> => {
    if (own === null && checkpoint !== null && !options.dryRun) {
      try { await saveCheckpoint(directory, repo, async () => { await assertCurrent(); return checkpoint; }); }
      catch (error) { return { action: "failed", reason: clean(error instanceof Error ? error.message : String(error)) }; }
    }
    const reason = ended();
    return reason === null ? skip(...skipped) : { action: "failed", reason };
  };
  const activitySinceBrief = grown(state.briefActivity, state.briefMarks);
  const since = checkpoint ? await changesSince(checkpoint, repo, hashesOf(context)) : { changed: context.changed, removed: [] };
  const signals = gateSignals(context, checkpoint, since, activitySinceBrief, now());
  const counts = { changedFiles: signals.changedSinceBrief.length + signals.removedSinceBrief.length, newActivityBytes: activitySinceBrief, minutesSinceBrief: signals.minutesSinceBrief };
  if (!checkpoint && context.changed.length === 0 && activitySinceBrief < MIN_ACTIVITY_BYTES) return keep("no changes or agent activity to brief yet", "deterministic", { signals: counts });
  if (checkpoint && !rebuild && counts.changedFiles === 0 && activitySinceBrief < MIN_ACTIVITY_BYTES) return keep(`source matches the last brief${checkpoint.base !== undefined && signals.baseMoved ? "; only the comparison base moved" : ""}`, "deterministic", { signals: counts });
  if (!recheck && !rebuild && checkpoint && (signals.minutesSinceBrief ?? Infinity) < tuning.debounceMinutes && counts.changedFiles < 5 * tuning.minFiles) {
    return keep(`last brief is under ${tuning.debounceMinutes} minutes old`, "deterministic", { signals: counts }, false);
  }

  if (options.judge && checkpoint && !rebuild) signals.changes = await changesSinceBrief(repo, checkpoint, signals.changedSinceBrief, signals.removedSinceBrief);
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, ...(options.signal ? [options.signal] : []), ...(lock ? [lock.lost] : [])]);
  let judgment: GateJudgment;
  try {
    judgment = rebuild ? { worthwhile: 1, scope: "full", stale: [...SECTIONS], judge: "heuristic", usage: null }
      : options.judge ? await jevGate(options.judge, signals, signal) : heuristicGate(signals, tuning.minFiles);
  }
  catch (error) {
    const reason = ended();
    if (reason !== null) return { action: "failed", reason };
    judgment = { ...heuristicGate(signals, tuning.minFiles), error: error instanceof Error ? clean(error.message) : "Jev was unavailable" };
  }
  const judged = { worthwhile: judgment.worthwhile, scope: judgment.scope, stale: judgment.stale, jevUsage: judgment.usage, signals: counts };
  if (judgment.scope === "skip" || judgment.worthwhile < tuning.gateThreshold) {
    const outcome = await keep(`${judgment.judge} judged a refresh not worthwhile (${judgment.worthwhile.toFixed(2)} < ${tuning.gateThreshold})`, judgment.judge, judged);
    return { ...outcome, judgment };
  }
  if (options.dryRun) return { action: "run", reason: `would run a ${judgment.scope} brief for ${judgment.stale.join(", ")}`, judgment };

  const update = judgment.scope === "update" && checkpoint !== null && (judgment.stale.length > 0 || signals.baseMoved);
  // The old change list was written against the old base, so it cannot be carried under a new one.
  const unstable = update ? new Set([...judgment.stale, ...unstableSections(checkpoint.brief, checkpoint.fileHashes, context), ...(signals.baseMoved ? ["changes", "diagrams"] : [])]) : null;
  const stale = unstable ? SECTIONS.filter((section) => unstable.has(section)) : [...SECTIONS];
  const why = rebuild ? "another comparison base was requested"
    : `${judgment.judge} judged ${judgment.scope === "update" ? "an" : "a"} ${judgment.scope} refresh worthwhile (${judgment.worthwhile.toFixed(2)})${!signals.baseMoved ? "" : checkpoint?.base === undefined ? "; the last brief does not name its comparison base" : "; the comparison base moved"}`;
  const reason = ended();
  if (reason !== null) return { action: "failed", reason, judgment };
  const chosen = decision("run", why, judgment.judge, { quickKey: key, ...judged, stale });
  await record(chosen);
  const prompt = buildPrompt(context, undefined, previousContext(checkpoint, since),
    update ? { previous: checkpoint.brief, stale, changedSinceBrief: signals.changedSinceBrief, baseMoved: signals.baseMoved, evidence: checkpoint.evidence } : undefined);
  const started = Date.now();
  // Stop the writer as soon as its brief could not be published. Staging, a database or a lockfile
  // moves the cheap key without touching collected source, so the real check confirms before the stop.
  let stopped: string | null = null;
  const stop = (reason: string) => { if (!signal.aborted) { stopped = reason; abort.abort(); } };
  let seen = key;
  let checking = false;
  const watcher = setInterval(() => {
    if (checking || signal.aborted) return;
    checking = true;
    void (async () => {
      const current = await quickKey(repo);
      if (current === seen) return;
      // A check that could not run proves nothing; the final check still protects the checkpoint.
      const result = await assertContextUnchanged(context).then(() => "same", (error: unknown) => /changed during/.test(String(error)) ? "changed" : "unknown");
      if (result === "same") seen = current;
      if (result === "changed") stop("Source changed during review; the writer was stopped early and no checkpoint was saved.");
    })().catch(() => {}).finally(() => { checking = false; });
  }, options.watchMs ?? 15_000);
  const run = (fields: Partial<Run>): Run => ({
    kind: "run", id: newId(), at: now().toISOString(), trigger: "auto", decision: chosen.id, ok: false, error: null, writer: null, model: null,
    attempts: 0, writerUsage: null, jevUsage: judgment.usage, churn: null, weakClaims: 0, removedClaims: 0, unsupportedAtDefault: 0, removed: [], elapsedMs: Date.now() - started, ...fields,
  });
  const spent = nothingSpent();
  try {
    const result = await generateBrief({
      context, prompt, writers: options.writers, deadline: started + options.config.timeoutSeconds * 1000, signal,
      judge: options.judge, verifyThreshold: tuning.verifyThreshold, carry: update ? { previous: checkpoint.brief, stale } : undefined, spent, log: options.log,
    });
    const written = await checkpointOf(context, result.brief);
    let published = key;
    await saveCheckpoint(directory, repo, async () => {
      published = await assertCurrent();
      // The watcher may have stopped the run as well.
      if (signal.aborted) throw new Error(CANCELLED);
      return { ...written, checkoutKey: published };
    });
    const total = judgment.usage && result.jevUsage ? { input: judgment.usage.input + result.jevUsage.input, output: judgment.usage.output + result.jevUsage.output } : judgment.usage ?? result.jevUsage;
    brief = context.generatedAt;
    await record(run({ ok: true, writer: result.writer, model: result.model, attempts: result.attempts, writerUsage: foldWriterUsage(result.writerUsage), jevUsage: total, churn: churn(checkpoint?.brief ?? null, result.brief, update ? stale : undefined), weakClaims: result.weakClaims, removedClaims: result.removedClaims, unsupportedAtDefault: result.unsupportedAtDefault, removed: result.removed }));
    await remember(published);
    const modelParts = result.model?.split("/") ?? [];
    const usage = result.writerUsageComplete && result.writerUsage && modelParts.length === 2 && modelParts.every(Boolean)
      ? { providerId: modelParts[0]!, modelId: modelParts[1]!, tokens: {
        input: result.writerUsage.input, output: result.writerUsage.output, reasoning: result.writerUsage.reasoning ?? 0,
        cacheRead: result.writerUsage.cacheRead ?? 0, cacheWrite: result.writerUsage.cacheWrite ?? 0,
      } }
      : undefined;
    return { action: "run", reason: `${judgment.scope} brief written by ${result.writer}`, judgment, briefPath: renderedPath(directory, repo), usage };
  } catch (error) {
    const message = stopped ?? ended() ?? (error instanceof Error && error.name !== "ZodError" ? clean(error.message) : "the generated brief did not satisfy the report contract");
    await record(run({ error: message.slice(0, 500), writer: spent.writer, model: spent.model, attempts: spent.attempts, writerUsage: foldWriterUsage(spent.usage) }));
    return { action: "failed", reason: message, judgment };
  } finally {
    clearInterval(watcher);
  }
}
