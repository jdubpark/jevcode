import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import { resolve } from "node:path";

import type { EvidenceFact } from "@jevcode/contracts";

import { notCapturedDiff, type PrepareDiff } from "../diff.js";
import { runGit } from "../git-run.js";
import {
  isConfigPath,
  isFormattingOnlyDiff,
  isLockfilePath,
  parseDiffHunks,
} from "../hunks.js";
import {
  resolveCollectorConfig,
  sinkFacts,
  type CollectorContext,
  type CollectorOptions,
  type FactSink,
} from "../sink.js";

export interface GitExecOptions {
  cwd?: string;
  allowFailure?: boolean;
}

export type GitExec = (args: string[], opts?: GitExecOptions) => Promise<string>;

export function defaultGitExec(): GitExec {
  return (args, opts) =>
    runGit(opts?.cwd ?? process.cwd(), args, { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 }).catch((error: unknown) => {
      if (!opts?.allowFailure) throw error;
      // `diff --no-index` exits 1 when it has a difference to print.
      return String((error as { stdout?: unknown }).stdout ?? "");
    });
}

export interface PorcelainChange {
  indexStatus: string;
  worktreeStatus: string;
}

/** The tree of a repository that has no commit yet. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Files that one call counts, so that their names fit on a command line. */
const COUNTED_AT_ONCE = 500;

/** Diffs of untracked files that run at the same time. */
const UNTRACKED_READS = 8;

/** Every changed file by name: new folders are opened up, and a rename is a deletion and an addition. */
export const STATUS_ARGS = ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"];

export function splitNul(output: string): string[] {
  return output.split("\0").filter((entry) => entry.length > 0);
}

/** Reads the output of STATUS_ARGS. */
export function parsePorcelain(output: string): Map<string, PorcelainChange> {
  const changes = new Map<string, PorcelainChange>();
  for (const line of splitNul(output)) {
    const file = line.slice(3);
    if (!isSafeRelativePath(file)) continue;
    changes.set(file, { indexStatus: line.charAt(0), worktreeStatus: line.charAt(1) });
  }
  return changes;
}

export function isUntracked(change: PorcelainChange | undefined): boolean {
  return change?.indexStatus === "?";
}

/** One file's diff against a commit. Git shows an untracked file only when it is compared with nothing. */
export function diffArgs(file: string, untracked: boolean, base: string): string[] {
  return untracked ? ["diff", "--no-index", "--", "/dev/null", file] : ["diff", base, "--", file];
}

interface LineCounts {
  added: number;
  removed: number;
}

interface FileDiff extends LineCounts {
  diffText: string;
}

/** Reads one entry of `git diff -z --numstat`. */
function parseCounts(entry: string): [file: string, counts: LineCounts] {
  const [added = "", removed = "", ...name] = entry.split("\t");
  // A binary file has "-" for both counts.
  return [name.join("\t"), { added: Number.parseInt(added, 10) || 0, removed: Number.parseInt(removed, 10) || 0 }];
}

/**
 * Reads the output of `git diff -z --numstat -p`: the counts of every file, then every file's patch in the same
 * order. Null when the two do not pair up.
 */
function parseDiffs(output: string): Map<string, FileDiff> | null {
  const diffs = new Map<string, FileDiff>();
  let at = 0;
  while (at < output.length && output[at] !== "\0") {
    const end = output.indexOf("\0", at);
    const [file, counts] = parseCounts(output.slice(at, end));
    diffs.set(file, { ...counts, diffText: "" });
    at = end + 1;
  }
  const patches: string[] = [];
  let header = "";
  for (const patch of output.slice(at + 1).split(/(?<=\n)(?=diff --git )/)) {
    // A file that became a link has two patches under the same header. A lone file owns the whole text.
    const own = patch.slice(0, patch.indexOf("\n"));
    if (patches.length > 0 && (own === header || diffs.size === 1)) patches[patches.length - 1] += patch;
    else patches.push(patch);
    header = own;
  }
  if (diffs.size > 0 && patches.length !== diffs.size) return null;
  [...diffs.values()].forEach((diff, index) => { diff.diffText = patches[index] ?? ""; });
  return diffs;
}

export function isSafeRelativePath(filePath: string): boolean {
  if (filePath.startsWith("/") || /^[a-zA-Z]:/.test(filePath)) return false;
  const segments = filePath.replace(/\\/g, "/").split("/");
  return !segments.includes("..") && filePath.length > 0;
}

export interface GitCollectorOptions extends CollectorOptions {
  execGit?: GitExec;
  // Builds git_hunk.diff from the raw diff. Default: notCapturedDiff (no text).
  prepareDiff?: PrepareDiff;
  /** The session's base commit, when this collector starts at a later one. Each fact then also counts from there. */
  sessionBase?: string | undefined;
}

export interface GitCollector {
  readonly repoPath: string;
  /** The commit that diffs start from: HEAD at the first read. */
  readonly baseCommit: string | undefined;
  readonly sink: FactSink;
  readonly facts: readonly EvidenceFact[];
  /** Remembers the changes that exist now, so that collect() does not report them. */
  baseline(): Promise<void>;
  collect(): Promise<EvidenceFact[]>;
}

export function createGitCollector(
  repoPath: string,
  opts: GitCollectorOptions = {},
): GitCollector {
  const cfg = resolveCollectorConfig(repoPath, opts);
  const ctx: CollectorContext = cfg.ctx;
  const execGit = opts.execGit ?? defaultGitExec();
  const git = (args: string[], allowFailure = false): Promise<string> =>
    execGit(args, { cwd: repoPath, allowFailure });
  const prepareDiff = opts.prepareDiff ?? notCapturedDiff;
  let base: string | undefined;
  let startedAt = 0;
  // The content of each file that was already changed at the baseline.
  const before = new Map<string, string>();
  // The content last reported per file. A pass runs git only for a file whose content changed.
  const reported = new Map<string, string>();
  const hashes = new Map<string, { stamp: string; hash: string }>();

  /** Changes with the file's bytes and mode. Null for a submodule, which has no bytes of its own. */
  async function contentOf(file: string): Promise<string | null> {
    const path = resolve(repoPath, file);
    const info = await lstat(path).catch(() => null);
    if (info === null) return "deleted";
    if (info.isSymbolicLink()) return `link ${await readlink(path).catch(() => "")}`;
    if (!info.isFile()) return null;
    const stamp = `${info.mtimeMs} ${info.ctimeMs} ${info.size}`;
    const known = hashes.get(file);
    if (known?.stamp === stamp) return known.hash;
    const digest = createHash("sha256").update(info.mode & 0o100 ? "x" : "-");
    try {
      for await (const chunk of createReadStream(path)) digest.update(chunk as Buffer);
    } catch {
      return "unreadable";
    }
    const hash = digest.digest("hex");
    hashes.set(file, { stamp, hash });
    return hash;
  }

  /**
   * The diffs of tracked files, read with one git call. When that call fails, because Git cannot read one of the
   * files or they are too much for one call, each half is read on its own.
   */
  async function trackedDiffs(files: readonly string[]): Promise<Map<string, FileDiff>> {
    if (files.length === 0) return new Map();
    const args = ["diff", "-z", "--numstat", "-p", "--no-renames", base ?? "HEAD", "--", ...files.map((file) => `:(literal)${file}`)];
    const alone = files.length === 1;
    const diffs = await git(args, alone).then(parseDiffs, () => null);
    if (diffs !== null || alone) return diffs ?? new Map();
    const half = files.length >> 1;
    return new Map([...(await trackedDiffs(files.slice(0, half))), ...(await trackedDiffs(files.slice(half)))]);
  }

  async function diffsOf(files: readonly string[], changes: ReadonlyMap<string, PorcelainChange>): Promise<Map<string, FileDiff>> {
    const diffs = await trackedDiffs(files.filter((file) => !isUntracked(changes.get(file))));
    // Git compares one untracked file per call.
    const untracked = files.filter((file) => isUntracked(changes.get(file))).values();
    await Promise.all(Array.from({ length: UNTRACKED_READS }, async () => {
      for (const file of untracked) {
        const diffText = await git(diffArgs(file, true, ""), true);
        const added = parseDiffHunks(diffText).reduce((total, hunk) => total + hunk.addedLines.length, 0);
        diffs.set(file, { added, removed: 0, diffText });
      }
    }));
    return diffs;
  }

  /** The lines of tracked files that changed since the session's base. Empty when the turn starts at that base, or when Git cannot tell. */
  async function sessionTotals(files: readonly string[]): Promise<Map<string, LineCounts>> {
    const totals = new Map<string, LineCounts>();
    const from = opts.sessionBase;
    if (from === undefined || from === base) return totals;
    for (let at = 0; at < files.length; at += COUNTED_AT_ONCE) {
      const some = files.slice(at, at + COUNTED_AT_ONCE);
      const output = await git(["diff", "-z", "--numstat", "--no-renames", from, "--", ...some.map((file) => `:(literal)${file}`)]).catch(() => null);
      if (output === null) continue;
      // Git does not list a file that is back to what it was.
      for (const file of some) totals.set(file, { added: 0, removed: 0 });
      for (const [file, counts] of splitNul(output).map(parseCounts)) totals.set(file, counts);
    }
    return totals;
  }

  async function changedFiles(): Promise<Map<string, PorcelainChange>> {
    if (startedAt === 0) startedAt = Math.floor(Date.now() / 1000);
    base ??= (await git(["rev-parse", "--verify", "-q", "HEAD"], true)).trim() || EMPTY_TREE;
    const changes = parsePorcelain(await git(STATUS_ARGS));
    // Work committed since the last pass is clean again, so status does not list it. A
    // commit older than this session came from a pull or a branch switch.
    const range = base === EMPTY_TREE ? "HEAD" : `${base}..HEAD`;
    const committed = await git(
      ["log", "--format=", "--name-only", "-z", "--no-renames", `--since=@${startedAt}`, range],
      true,
    );
    for (const file of splitNul(committed)) {
      if (!changes.has(file) && isSafeRelativePath(file)) changes.set(file, { indexStatus: " ", worktreeStatus: "M" });
    }
    // An untracked repository inside this one is listed as a folder.
    for (const file of [...changes.keys()]) if (file.endsWith("/")) changes.delete(file);
    return changes;
  }

  return {
    repoPath,
    get baseCommit(): string | undefined {
      return base;
    },
    sink: cfg.sink,
    get facts(): readonly EvidenceFact[] {
      return sinkFacts(cfg.sink);
    },
    async baseline(): Promise<void> {
      const changes = await changedFiles();
      const submodules: string[] = [];
      for (const file of changes.keys()) {
        const content = await contentOf(file);
        if (content === null) submodules.push(file);
        else before.set(file, content);
      }
      for (const [file, diff] of await diffsOf(submodules, changes)) before.set(file, diff.diffText);
    },
    async collect(): Promise<EvidenceFact[]> {
      const changes = await changedFiles();
      // Forget files that are no longer changed, so a file that returns emits again.
      for (const file of [...reported.keys()]) {
        if (!changes.has(file)) reported.delete(file);
      }
      const last = (file: string): string | undefined => reported.get(file) ?? before.get(file);
      const pending = new Map<string, string | null>();
      for (const file of changes.keys()) {
        const content = await contentOf(file);
        if (content === null || content !== last(file)) pending.set(file, content);
      }
      const diffs = await diffsOf([...pending.keys()], changes);
      const totals = await sessionTotals([...pending.keys()].filter((file) => !isUntracked(changes.get(file))));
      const emitted: EvidenceFact[] = [];
      for (const [file, content] of pending) {
        const diff = diffs.get(file);
        if (diff === undefined || diff.diffText.trim() === "" || (content === null && diff.diffText === last(file))) continue;
        reported.set(file, content ?? diff.diffText);
        const sessionTotal = totals.get(file);
        const fact: EvidenceFact = {
          type: "git_hunk",
          repoId: ctx.repoId,
          sessionId: ctx.sessionId,
          file,
          added: diff.added,
          removed: diff.removed,
          isFormattingOnly: isFormattingOnlyDiff(diff.diffText),
          isConfigOnly: isConfigPath(file),
          isLockfile: isLockfilePath(file),
          ...(sessionTotal !== undefined ? { sessionTotal } : {}),
          diff: prepareDiff(file, diff.diffText),
          ts: cfg.now(),
        };
        cfg.sink.push(fact);
        emitted.push(fact);
      }
      return emitted;
    },
  };
}
