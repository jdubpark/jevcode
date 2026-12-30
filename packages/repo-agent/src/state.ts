import { mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { BriefSchema, referencedEvidence, REMOVAL_NOTE, renderBrief, type Brief } from "./report.js";
import { contextFingerprint, gitChanges, hashesOf, quotedChanges, sourceHashes, type RepoContext } from "./collect.js";
import { clean, git, hash, readSource, replaceFile } from "./io.js";
import { withLock } from "./lock.js";

/** A brief and everything that says how current it is. It is one file, so that one step replaces all of it. */
const CheckpointSchema = z.object({
  version: z.literal(1), repo: z.string(), generatedAt: z.string(), fingerprint: z.string(), head: z.string().nullable(),
  fileHashes: z.record(z.string()), brief: BriefSchema,
  evidence: z.array(z.object({ source: z.string(), line: z.number().int().positive(), path: z.string().nullable(), text: z.string() })).default([]),
  // Absent in checkpoints written before automatic runs could be requested over a fixed base.
  base: z.string().nullable().optional(),
  coverage: z.array(z.string()).optional(),
  // The checkout this brief was written for, when it came from another worktree of the same repository.
  inheritedFrom: z.string().optional(),
  // quickKey of the checkout this brief describes, when it was read right before the brief was saved.
  checkoutKey: z.string().optional(),
  // What the patched paths and the changed ones outside the scan held (see RepoContext). Absent in older checkpoints.
  quoted: z.record(z.string().nullable()).optional(),
  // `quoted` has every changed path outside the scan. Older checkpoints have only the patched ones.
  recordsUnscanned: z.literal(true).optional(),
  // Which paths had another mode than in the base (see RepoContext). Absent in older checkpoints, which say nothing about it.
  modes: z.record(z.string()).optional(),
  // Redacted content of the files that differed from the base, so the refresh gate can show what changed since.
  // Older versions kept it in a file of its own.
  snapshot: z.record(z.string()).optional(),
});
export type Checkpoint = z.infer<typeof CheckpointSchema>;
const statePath = (directory: string, repo: string): string => path.join(directory, `${hash(repo)}.json`);
const LegacySnapshotSchema = z.object({ files: z.record(z.string()) });

/** A copy of the latest brief for people to open. Jevcode never reads it: `jevcode show` renders the checkpoint. */
export const renderedPath = (directory: string, repo: string): string => path.join(directory, `${hash(repo)}.md`);

export const renderCheckpoint = (checkpoint: Checkpoint): string =>
  renderBrief(checkpoint.brief, { repo: checkpoint.repo, base: checkpoint.base, head: checkpoint.head, limitations: checkpoint.coverage ?? [], patches: [], activity: [] }, checkpoint.evidence);

/** The record of a brief. It reads the changed files, so build it before the last freshness check. */
export async function checkpointOf(context: RepoContext, brief: Brief): Promise<Checkpoint> {
  const snapshot: Record<string, string> = {};
  let total = 0;
  for (const file of context.changed) {
    const text = await readSource(context.repo, file);
    if (text === null) continue;
    const cleaned = clean(text, file);
    if (total + cleaned.length > 1_500_000) break;
    snapshot[file] = cleaned;
    total += cleaned.length;
  }
  return {
    version: 1, repo: context.repo, generatedAt: context.generatedAt, fingerprint: contextFingerprint(context), head: context.head, base: context.base, coverage: context.limitations,
    fileHashes: hashesOf(context), quoted: context.quoted, recordsUnscanned: true, modes: context.modes, snapshot, brief, evidence: referencedEvidence(brief, context),
  };
}

/** Resolve existing parent aliases without creating directories in the inspected checkout. */
export async function resolveStateDirectory(directory: string, repo: string): Promise<string> {
  let parent = path.resolve(directory);
  const missing: string[] = [];
  for (;;) {
    try { parent = await realpath(parent); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path.dirname(parent)) throw error;
      missing.unshift(path.basename(parent));
      parent = path.dirname(parent);
    }
  }
  const resolved = path.join(parent, ...missing);
  if (resolved === repo || resolved.startsWith(repo + path.sep)) throw new Error("Checkpoint directory must be outside the target repository; use --no-state to disable persistence.");
  return resolved;
}

export async function readCheckpoint(directory: string, repo: string): Promise<Checkpoint | null> {
  try {
    const raw = await readFile(statePath(directory, repo), "utf8");
    const parsed = CheckpointSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.repo !== repo) throw new Error("Invalid checkpoint");
    const legacySnapshot = async () => LegacySnapshotSchema.parse(JSON.parse(await readFile(path.join(directory, `${hash(repo)}.snapshot.json`), "utf8"))).files;
    return { ...parsed.data, snapshot: parsed.data.snapshot ?? await legacySnapshot().catch(() => undefined) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`The stored brief is unreadable. Delete ${statePath(directory, repo)} to start over, or run jevcode brief --no-state for one brief without it.`);
  }
}

/**
 * Files that no longer hold what the brief was written from. `current` holds the source hashes of the checkout now.
 * `unknown` names the changed ones that may be as they were, because nothing says what they held.
 */
export async function changesSince(checkpoint: Checkpoint, repo: string, current?: Record<string, string>): Promise<{ changed: string[]; removed: string[]; unknown: string[] }> {
  const hashes = current ?? await sourceHashes(repo);
  const quoted = checkpoint.quoted ?? {};
  const removed = Object.keys(checkpoint.fileHashes).filter((file) => hashes[file] === undefined);
  const compare = (base: string | null) => gitChanges(repo, base, { quoted, modes: checkpoint.modes ?? {} }, hashes);
  const compared = checkpoint.base === undefined ? null : await compare(checkpoint.base).catch(() => null);
  // Without the base, Git can only list every path. The content of the recorded ones can still be compared.
  const { modes, unrecorded } = compared ?? { ...await compare(null), modes: [] };
  const changed = [...Object.keys(hashes).filter((file) => checkpoint.fileHashes[file] !== hashes[file]), ...await quotedChanges(repo, quoted), ...(checkpoint.modes === undefined ? [] : modes), ...unrecorded];
  return {
    changed: [...new Set(changed)].filter((file) => !removed.includes(file)), removed,
    unknown: compared !== null && checkpoint.recordsUnscanned ? [] : unrecorded.filter((file) => !removed.includes(file)),
  };
}

export function previousContext(previous: Checkpoint | null, { changed, removed }: { changed: string[]; removed: string[] }): unknown {
  if (previous === null) return null;
  return {
    generatedAt: previous.generatedAt, head: previous.head,
    note: "This was generated, not reviewed or approved. File differences compare source hashes, not an exact previous working-tree patch. Current patches still use the explicit base/HEAD.",
    changedSinceBrief: changed.slice(0, 250), removedSinceBrief: removed.slice(0, 250),
    omittedPaths: Math.max(0, changed.length - 250) + Math.max(0, removed.length - 250),
    summary: previous.brief.summary, review: previous.brief.review, unknowns: previous.brief.unknowns.filter((entry) => !REMOVAL_NOTE.test(entry)),
  };
}

/** Names the checkout that has the newest brief of a repository; all its worktrees share one Git directory. */
const FamilySchema = z.object({ repo: z.string() });
async function familyPath(directory: string, repo: string): Promise<string> {
  const common = (await git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
  return path.join(directory, `${hash(await realpath(common))}.family.json`);
}

/** Below this share of identical files, another worktree's brief describes a different system. */
const MIN_SHARED = 0.8;

/**
 * Gives a checkout without a brief the newest brief of another worktree of the same repository, so that
 * only its own differences are weighed and paid for. File hashes, base and time stay those of the
 * original, and links point into this checkout. Returns null when there is none, or it is too different.
 * With `sameBase`, a brief over another base counts as none. Nothing is stored here.
 */
export async function inheritCheckpoint(directory: string, context: RepoContext, { sameBase }: { sameBase: boolean }): Promise<Checkpoint | null> {
  const source = await familyPath(directory, context.repo).then((file) => readFile(file, "utf8")).then((text) => FamilySchema.parse(JSON.parse(text)).repo, () => null);
  const original = source === null ? null : await readCheckpoint(directory, source).catch(() => null);
  if (!original || (sameBase && original.base !== context.base)) return null;
  const files = Object.entries(context.files);
  const shared = files.filter(([file, info]) => original.fileHashes[file] === info.hash).length;
  if (shared < MIN_SHARED * Math.max(files.length, Object.keys(original.fileHashes).length)) return null;
  return {
    ...original, repo: context.repo, inheritedFrom: original.repo, checkoutKey: undefined,
    coverage: [`This brief was written for another worktree of this repository, ${original.repo}.`, ...(original.coverage ?? [])],
  };
}

/**
 * Atomic, per-worktree state; concurrent or older runs cannot overwrite a newer checkpoint, and an inherited one
 * replaces none. `last` makes the last checks and returns what to store, or throws. It runs when nothing but the
 * write is left to wait for.
 */
export async function saveCheckpoint(directory: string, repo: string, last: () => Promise<Checkpoint>): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = statePath(directory, repo);
  await withLock(target + ".lock", async () => {
    const previous = await readCheckpoint(directory, repo);
    const checkpoint = await last();
    if (previous && (checkpoint.inheritedFrom !== undefined || previous.generatedAt > checkpoint.generatedAt)) return;
    await replaceFile(renderedPath(directory, repo), `Written ${checkpoint.generatedAt}. This is a copy; \`jevcode show\` says how current the brief is.\n\n${renderCheckpoint(checkpoint)}`);
    await replaceFile(target, JSON.stringify(checkpoint));
    // Without this pointer the brief is still complete; only a later worktree loses its head start.
    if (checkpoint.inheritedFrom === undefined) await familyPath(directory, repo).then((file) => replaceFile(file, JSON.stringify({ repo }))).catch(() => {});
  });
}
