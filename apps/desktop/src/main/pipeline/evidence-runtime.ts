import { readdirSync } from "node:fs";

import type { EvidenceFact } from "@jevcode/contracts";
import {
  createCommandCollector,
  createFileWatcher,
  createGitCollector,
  createRevertDetector,
  createTestCollector,
  defaultGitExec,
  diffArgs,
  isUntracked,
  parsePorcelain,
  runGit,
  STATUS_ARGS,
  type FactSink,
  type GitCollector,
  type RevertDetector,
} from "@jevcode/evidence-engine";
import { commandKind } from "@jevcode/trace-viewer/model";

import { prepareDiffForStorage } from "./redactor.js";

/** The longest time that reading the repository can hold back a turn of the agent. */
const BASELINE_WAIT_MS = 10_000;
/** The pauses before the second and the third try. */
const BASELINE_RETRY_MS = [300, 700];
/** The file watcher hears of a write a moment after it. */
const WATCHER_LAG_MS = 250;

export interface EvidenceSessionOptions {
  repoId: string;
  sessionId: string;
  repoPath: string;
  /** The commit that was checked out when the repository was opened. Used when Git cannot say what is checked out now. */
  baseCommit?: string;
  sink: FactSink;
  onFact?: (fact: EvidenceFact) => void;
  pollGitMs?: number;
  log?: (message: string) => void;
}

/** Collects a session's evidence, one turn of the agent at a time. */
export interface EvidenceSession {
  /** The commit that was checked out when the session's first turn started. */
  readonly baseCommit: string | undefined;
  /** From begin() or carryOn() until stop(). */
  readonly collecting: boolean;
  /**
   * Starts collecting for a turn that is about to start. The changes that exist already are the person's: they are
   * noted and not reported. False when Git could not be read before the turn. Then nothing is taken for the person's,
   * and every change is reported, so that none of the agent's is hidden.
   */
  begin(): Promise<boolean>;
  /** Collects again after stop(), for a turn that started right after the last one. Reports what changed since. */
  carryOn(): void;
  /** Reads the changes made until now. */
  collect(): Promise<void>;
  stop(): Promise<void>;
  // sourceCallId: command_completed.callId of the agent call (R2).
  // commandFailed: the agent program reports the command as failed, whatever its exit code.
  observeCommand(command: string, exitCode: number, sourceCallId?: string, commandFailed?: true): void;
  observeTestOutput(command: string, output: string, sourceCallId?: string, exitCode?: number, commandFailed?: true): void;
}

export function isEBADF(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ("code" in error && (error as NodeJS.ErrnoException).code === "EBADF") {
    return true;
  }
  return error.message.includes("spawn EBADF");
}

export function countOpenFds(): number | null {
  if (process.platform !== "darwin") return null;
  try {
    return readdirSync("/dev/fd").filter((entry) => /^\d+$/.test(entry)).length;
  } catch {
    return null;
  }
}

function describeSpawnError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (!isEBADF(error)) return message;
  const fds = countOpenFds();
  if (fds === null) return message;
  return `${message} (${fds} open fds; macOS posix_spawn rejects stdio pipes above ~10239, libuv/libuv#5204)`;
}

function createFailureTracker(log: (message: string) => void) {
  let consecutive = 0;
  return {
    success(): void {
      consecutive = 0;
    },
    failure(source: string, error: unknown): void {
      consecutive++;
      if (consecutive !== 1 && consecutive % 10 !== 0) return;
      log(
        `evidence poll: ${source} failed (${consecutive} consecutive): ${describeSpawnError(error)}`,
      );
    },
  };
}

/** The commit that is checked out, or "" before the first commit. */
async function readHead(repoPath: string): Promise<string> {
  try {
    return (await runGit(repoPath, ["rev-parse", "--verify", "-q", "HEAD"], { timeout: 60_000 })).trim();
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return "";
    throw error;
  }
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** The promise's value, or null when it takes longer than `ms`. */
export async function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** What one turn compares the repository with. */
interface TurnCollectors {
  git: GitCollector;
  reverts: RevertDetector;
}

export function createEvidenceSession(
  options: EvidenceSessionOptions,
): EvidenceSession {
  const bridgeSink: FactSink = {
    push(fact: EvidenceFact): void {
      options.sink.push(fact);
      options.onFact?.(fact);
    },
  };
  const collectorOptions = {
    repoId: options.repoId,
    sessionId: options.sessionId,
    sink: bridgeSink,
  };
  const fileWatcher = createFileWatcher(options.repoPath, collectorOptions);
  const commandCollector = createCommandCollector(options.repoPath, collectorOptions);
  // Hoisted per evidence session: one collector parses every test command
  // completion instead of constructing a fresh collector (and its config)
  // on each observeTestOutput call.
  const testCollector = createTestCollector(options.repoPath, {
    ...collectorOptions,
    isTestCommand: (command) => commandKind(command) === "test",
  });
  const log = options.log ?? ((message: string) => console.warn(message));
  const baselineTracker = createFailureTracker(log);
  const collectTracker = createFailureTracker(log);
  const checkTracker = createFailureTracker(log);
  const git = defaultGitExec();
  let first: GitCollector | undefined;
  let turn: TurnCollectors | undefined;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let collecting = false;
  // Tells a begin() whether collecting was stopped or started again while it waited for Git.
  let run = 0;
  let pass: Promise<void> | null = null;
  let beginning: Promise<boolean> = Promise.resolve(true);

  /** `head`: where the turn starts from. The collector's own first read can come after the agent's first commit. */
  const collectorsFrom = (head: string | undefined): TurnCollectors => ({
    git: createGitCollector(options.repoPath, {
      ...collectorOptions,
      prepareDiff: prepareDiffForStorage,
      sessionBase: first?.baseCommit,
      execGit: (args, opts) => (args[0] === "rev-parse" && head !== undefined ? Promise.resolve(head) : git(args, opts)),
    }),
    reverts: createRevertDetector(options.repoPath, collectorOptions),
  });

  // Collectors push every fact into bridgeSink themselves; re-pushing the
  // returned facts would deliver each one twice.
  const collectGit = async (collector: GitCollector): Promise<void> => {
    try {
      await collector.collect();
      collectTracker.success();
    } catch (error) {
      collectTracker.failure("git collect", error);
    }
  };
  const checkReverts = async (reverts: RevertDetector): Promise<void> => {
    try {
      await reverts.check();
      checkTracker.success();
    } catch (error) {
      checkTracker.failure("revert check", error);
    }
  };
  // A pass over many files can outlast the interval. A second one would report them twice.
  const poll = (): Promise<void> => {
    if (pass !== null) return pass;
    if (turn === undefined) return Promise.resolve();
    const current = Promise.all([collectGit(turn.git), checkReverts(turn.reverts)]).then(() => {
      if (pass === current) pass = null;
    });
    pass = current;
    return current;
  };
  const watch = (): void => {
    fileWatcher.start();
    pollTimer ??= setInterval(() => void poll(), options.pollGitMs ?? 5000);
  };

  const beginTurn = async (): Promise<boolean> => {
    collecting = true;
    turn = undefined;
    const mine = ++run;
    let head = options.baseCommit;
    let waiting = true;
    const note = async (): Promise<TurnCollectors | null> => {
      for (const retryAfter of [...BASELINE_RETRY_MS, null]) {
        try {
          head = await readHead(options.repoPath);
          const noted = collectorsFrom(head);
          // The first check only notes where the reflog stands.
          await Promise.all([noted.git.baseline(), checkReverts(noted.reverts)]);
          baselineTracker.success();
          return noted;
        } catch (error) {
          baselineTracker.failure("git read before the turn", error);
          if (retryAfter === null || !waiting) return null;
          await delay(retryAfter);
        }
      }
      return null;
    };
    const noted = await within(note(), BASELINE_WAIT_MS);
    waiting = false;
    if (run !== mine) return true;
    // A read that ends after this point is dropped: it could take the agent's first edits for the person's.
    turn = noted ?? collectorsFrom(head);
    first ??= turn.git;
    pass = null;
    watch();
    // Starts before the agent does, so that the agent's first commits count as made during the turn.
    if (noted === null) void poll();
    return noted !== null;
  };

  return {
    get baseCommit(): string | undefined {
      return first?.baseCommit;
    },
    get collecting(): boolean {
      return collecting;
    },
    begin(): Promise<boolean> {
      // A second call for the same turn waits for the same read.
      if (!collecting) beginning = beginTurn();
      return beginning;
    },
    carryOn(): void {
      if (collecting || turn === undefined) return;
      collecting = true;
      run += 1;
      watch();
    },
    async collect(): Promise<void> {
      await delay(WATCHER_LAG_MS);
      // The pass that runs may have read a file before its last change.
      await pass;
      await poll();
    },
    async stop(): Promise<void> {
      collecting = false;
      run += 1;
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      await fileWatcher.stop();
    },
    observeCommand(command: string, exitCode: number, sourceCallId?: string, commandFailed?: true): void {
      commandCollector.observe(command, exitCode, sourceCallId, commandFailed);
    },
    observeTestOutput(command: string, output: string, sourceCallId?: string, exitCode?: number, commandFailed?: true): void {
      testCollector.collect(output, command, undefined, sourceCallId, exitCode, commandFailed);
    },
  };
}

/** One line in place of a file's diff, laid out as a diff so that the viewer shows it under the file's name. */
function diffNote(file: string, text: string): string {
  return `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -0,0 +0,0 @@\n ${text}\n`;
}

/** The files' diffs as text that can be stored: each file passes the collector's redaction and size rules. */
export async function gitDiffFiles(
  repoPath: string,
  files: readonly string[],
  baseCommit?: string,
): Promise<string> {
  const git = defaultGitExec();
  const changes = parsePorcelain(await git([...STATUS_ARGS, "--", ...files], { cwd: repoPath, allowFailure: true }));
  const chunks: string[] = [];
  for (const file of files) {
    const untracked = isUntracked(changes.get(file));
    let raw: string;
    try {
      raw = await git(diffArgs(file, untracked, baseCommit ?? "HEAD"), { cwd: repoPath, allowFailure: untracked });
    } catch {
      chunks.push(diffNote(file, "Diff unavailable: Git could not read this file."));
      continue;
    }
    // A folder or a pattern would bring in files whose own names were not checked.
    if ((raw.match(/^diff --git /gm)?.length ?? 0) > 1) {
      chunks.push(diffNote(file, "Not shown: this path covers more than one file."));
      continue;
    }
    const diff = prepareDiffForStorage(file, raw);
    if (diff.text === undefined) {
      chunks.push(diffNote(file, "Not shown: this file can hold secrets."));
      continue;
    }
    chunks.push(diff.text);
    if (diff.truncated) {
      const kb = (bytes: number) => `${Math.ceil(bytes / 1024)} KB`;
      chunks.push(diffNote(file, `Only the first ${kb(Buffer.byteLength(diff.text))} of ${kb(diff.bytes)} are shown.`));
    }
  }
  return chunks.join("");
}
