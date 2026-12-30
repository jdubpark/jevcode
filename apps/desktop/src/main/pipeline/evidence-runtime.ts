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
  STATUS_ARGS,
  type FactSink,
} from "@jevcode/evidence-engine";

import { prepareDiffForStorage } from "./redactor.js";

export interface EvidenceSessionOptions {
  repoId: string;
  sessionId: string;
  repoPath: string;
  sink: FactSink;
  onFact?: (fact: EvidenceFact) => void;
  pollGitMs?: number;
  log?: (message: string) => void;
}

export interface EvidenceSession {
  /** The commit that was checked out when the session started. */
  readonly baseCommit: string | undefined;
  // The first start resolves after the changes that exist already are noted.
  start(): Promise<void>;
  stop(): Promise<void>;
  // sourceCallId: command_completed.callId of the agent call (R2).
  observeCommand(command: string, exitCode: number, sourceCallId?: string): void;
  observeTestOutput(command: string, output: string, sourceCallId?: string, exitCode?: number): void;
  observeReset(files: readonly string[]): void;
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
  const gitCollector = createGitCollector(options.repoPath, {
    ...collectorOptions,
    prepareDiff: prepareDiffForStorage,
  });
  const fileWatcher = createFileWatcher(options.repoPath, collectorOptions);
  const commandCollector = createCommandCollector(options.repoPath, collectorOptions);
  const revertDetector = createRevertDetector(options.repoPath, collectorOptions);
  // Hoisted per evidence session: one collector parses every test command
  // completion instead of constructing a fresh collector (and its config)
  // on each observeTestOutput call.
  const testCollector = createTestCollector(options.repoPath, collectorOptions);
  const log = options.log ?? ((message: string) => console.warn(message));
  const collectTracker = createFailureTracker(log);
  const checkTracker = createFailureTracker(log);
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  let hasBaseline = false;
  let polling = false;

  // Collectors push every fact into bridgeSink themselves; re-pushing the
  // returned facts would deliver each one twice.
  const collectGit = async (): Promise<void> => {
    try {
      if (hasBaseline) {
        await gitCollector.collect();
      } else {
        // The user's own edits. When this pass fails, the next one is the baseline.
        await gitCollector.baseline();
        hasBaseline = true;
      }
      collectTracker.success();
    } catch (error) {
      collectTracker.failure(hasBaseline ? "git collect" : "initial git collect", error);
    }
  };
  const checkReverts = async (): Promise<void> => {
    try {
      await revertDetector.check();
      checkTracker.success();
    } catch (error) {
      checkTracker.failure("revert check", error);
    }
  };
  // A pass over many files can outlast the interval. A second one would report them twice.
  const poll = async (): Promise<void> => {
    if (polling) return;
    polling = true;
    await Promise.all([collectGit(), checkReverts()]);
    polling = false;
  };

  return {
    get baseCommit(): string | undefined {
      return gitCollector.baseCommit;
    },
    // Also restarts a stopped session (a paused stop, then resume). The git
    // collector keeps what it reported, so the first pass reports only what
    // changed meanwhile.
    async start(): Promise<void> {
      if (pollTimer !== null) return;
      stopped = false;
      await poll();
      // stop() ran during the first pass: start nothing.
      if (stopped || pollTimer !== null) return;
      fileWatcher.start();
      pollTimer = setInterval(() => void poll(), options.pollGitMs ?? 5000);
    },
    async stop(): Promise<void> {
      stopped = true;
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      await fileWatcher.stop();
    },
    observeCommand(command: string, exitCode: number, sourceCallId?: string): void {
      commandCollector.observe(command, exitCode, sourceCallId);
    },
    observeTestOutput(command: string, output: string, sourceCallId?: string, exitCode?: number): void {
      testCollector.collect(output, command, undefined, sourceCallId, exitCode);
    },
    observeReset(files: readonly string[]): void {
      revertDetector.observeReset(files);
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
