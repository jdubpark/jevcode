import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { aggregateComponentEdges, componentize, componentOf, isTestPath } from "@jevcode/codebase-map";
import { scanRepo } from "@jevcode/codebase-map/node";
import { createImportExtractor, languageForPath, resolveSpecifier } from "@jevcode/evidence-engine";
import { prepareDiffForStorage } from "@jevcode/evidence-engine/redactor";
import { assertLogCount, readActivity, type ActivityLog } from "./activity.js";
import { clean, eligible, git, hash, readSource } from "./io.js";

export interface CollectOptions {
  repo: string;
  base?: string;
  logs?: string[];
  /** Activity that was read already, such as from stdin. */
  activity?: ActivityLog[];
  focus?: string[];
  /** Read the end of each log instead of the beginning, for live sessions. */
  activityTail?: boolean;
}
export interface RepoContext {
  version: 1;
  repo: string;
  generatedAt: string;
  head: string | null;
  base: string | null;
  files: Record<string, { hash: string; lines: number }>;
  components: { id: string; path: string; name: string; files: number; examples: string[]; entryPoints: string[]; incoming: number; outgoing: number; changed: number }[];
  edges: { from: string; to: string; count: number; examples: string[] }[];
  changed: string[];
  patches: { source: string; path: string; text: string; truncated: boolean }[];
  /**
   * What each patched path held right before its patch was read, and what each other changed path held that the scan
   * leaves out: a large or binary file, a link, a submodule or a deleted file.
   */
  quoted: Record<string, string | null>;
  /** Git's mode of each changed source path that is not an ordinary file as in the base (see `differences`). */
  modes: Record<string, string>;
  documents: { path: string; text: string }[];
  activity: ActivityLog[];
  focus: string[];
  limitations: string[];
}

/** The real top-level path of the checkout containing `repo`; worktrees stay distinct. */
export async function repositoryRoot(repo: string): Promise<string> {
  const requested = await realpath(path.resolve(repo));
  return realpath((await git(requested, ["rev-parse", "--show-toplevel"])).trim());
}

export async function collectRepository(options: CollectOptions): Promise<RepoContext> {
  const repo = await repositoryRoot(options.repo);
  const head = await git(repo, ["rev-parse", "--verify", "HEAD"]).then((value) => value.trim(), () => null);
  const base = options.base === undefined ? head : (await git(repo, ["rev-parse", "--verify", "--end-of-options", `${options.base}^{commit}`])).trim();
  const focus = (options.focus ?? []).map((entry) => entry.replace(/\/$/, ""));
  if (focus.some((entry) => !eligible(entry) || entry === "")) throw new Error("Focus paths must be repository-relative source paths.");
  assertLogCount((options.logs?.length ?? 0) + (options.activity?.length ?? 0));
  const limitations = [
    "Component boundaries are inferred from repository layout; they are not an approved architecture.",
    "Static import edges cover JavaScript/TypeScript only and do not prove runtime flows or complete dependency coverage.",
    "No tests or builds are run. Supplied activity is historical evidence, not proof that the current checkout passes.",
  ];
  const files: RepoContext["files"] = Object.create(null) as RepoContext["files"];
  const imports = new Map<string, string[]>();
  const documents: RepoContext["documents"] = [];
  const extractor = createImportExtractor({ size: 2 });
  let parseFailures = 0;
  let excluded = 0;
  const scan = await scanRepo(repo, {
    async visit(file, source) {
      if (!eligible(file.path) || await realpath(path.join(repo, file.path)).catch(() => "") !== path.join(repo, file.path)) { excluded += 1; return; }
      files[file.path] = { hash: file.hash, lines: source.split("\n").length };
      if (/(^|\/)(README\.md|AGENTS\.md|ARCHITECTURE\.md)$/.test(file.path) || /^docs\/(architecture|design)\.md$/i.test(file.path)) {
        documents.push({ path: file.path, text: clean(source, file.path).slice(0, 3000) });
      }
      const language = languageForPath(file.path);
      if (language === null || language === "json" || isTestPath(file.path)) return;
      try { imports.set(file.path, (await extractor.extract(file.path, source, language)).specifiers); }
      catch { parseFailures += 1; }
    },
  }).finally(() => extractor.dispose());
  const scanned = scan.files.filter((file) => files[file.path] !== undefined);
  const drafts = componentize(scanned, scan.manifest);
  const owner = componentOf(drafts);
  const resolution = {
    files: new Set(Object.keys(files)), tsPaths: scan.tsconfig.paths, baseUrl: scan.tsconfig.baseUrl,
    workspacePackages: Object.fromEntries(Object.entries(scan.manifest.packageNames).map(([dir, name]) => [name, dir])),
  };
  const links: { from: string; to: string }[] = [];
  for (const [from, specifiers] of imports) {
    for (const specifier of specifiers) {
      const result = resolveSpecifier(from, specifier, resolution);
      if (result.kind === "file") links.push({ from, to: result.path });
    }
  }
  const graph = aggregateComponentEdges(links, owner);
  const { paths: allChanged, added, modes } = await differences(repo, base);
  const changed = allChanged.filter(eligible);
  const selected = [...changed].sort((a, b) => Number(focus.some((p) => b === p || b.startsWith(p + "/"))) - Number(focus.some((p) => a === p || a.startsWith(p + "/"))));
  const patches: RepoContext["patches"] = [];
  const quoted: RepoContext["quoted"] = {};
  let remaining = 48_000;
  for (const file of selected.slice(0, 30)) {
    if (remaining <= 0) break;
    quoted[file] = await contentHash(repo, file);
    let raw: string;
    if (base === null || added.has(file)) {
      const text = await readSource(repo, file);
      if (text === null) continue;
      raw = `New file: ${file}\n${text}`;
    } else {
      raw = await git(repo, ["diff", "--no-renames", "--unified=3", base, "--", `:(literal)${file}`]);
    }
    const prepared = prepareDiffForStorage(file, raw);
    const text = clean(prepared.text ?? "", file).slice(0, Math.min(12_000, remaining));
    remaining -= text.length;
    patches.push({ source: `patch:${patches.length + 1}`, path: file, text, truncated: prepared.truncated || text.length < (prepared.text?.length ?? 0) });
  }
  Object.assign(quoted, await contentHashes(repo, changed.filter((file) => files[file] === undefined && !Object.hasOwn(quoted, file))));
  if (scan.partial) limitations.push("Repository scan reached the 20,000 candidate file limit; architecture coverage is partial.");
  if (parseFailures) limitations.push(`Import parsing failed for ${parseFailures} files.`);
  if (excluded) limitations.push(`${excluded} secret or symlinked files were excluded.`);
  if (allChanged.length !== changed.length) limitations.push(`${allChanged.length - changed.length} changed paths were excluded by secret/generated/binary rules.`);
  if (patches.length < changed.length || patches.some((patch) => patch.truncated)) limitations.push("Change excerpts are partial. Inspect relevant source before drawing conclusions; deleted content may require the base revision.");
  if (graph.total > graph.edges.length) limitations.push("The component edge list was capped.");
  const activity = await Promise.all((options.logs ?? []).map((file, index) => readActivity(path.resolve(file), `activity:${index + 1}`, options.activityTail)));
  for (const log of options.activity ?? []) {
    const source = `activity:${activity.length + 1}`;
    activity.push({ ...log, source, records: log.records.map((entry) => ({ ...entry, source })) });
  }
  for (const log of activity) if (log.omitted || log.truncated) limitations.push(`${log.source}: ${log.omitted} unique or unsupported records omitted; byte limit reached: ${log.truncated}.`);
  if (activity.length === 0) limitations.push("No agent activity supplied. Intent, authorship, decisions and test outcomes cannot be recovered from Git alone.");
  const counts = new Map<string, number>();
  for (const file of changed) { const id = owner(file); if (id) counts.set(id, (counts.get(id) ?? 0) + 1); }
  const components = drafts.map((draft) => ({
    id: draft.id, path: draft.rootPath, name: draft.name, files: draft.files.length,
    examples: draft.files.filter((file) => !isTestPath(file)).slice(0, 8), entryPoints: draft.entryPoints,
    incoming: graph.edges.filter((edge) => edge.to === draft.id).length,
    outgoing: graph.edges.filter((edge) => edge.from === draft.id).length,
    changed: counts.get(draft.id) ?? 0,
  })).sort((a, b) => b.changed - a.changed || b.incoming - a.incoming || a.path.localeCompare(b.path));
  const latestHead = await git(repo, ["rev-parse", "--verify", "HEAD"]).then((value) => value.trim(), () => null);
  if (latestHead !== head) throw new Error("HEAD changed during collection. Retry against a stable checkout.");
  return {
    version: 1, repo, generatedAt: new Date().toISOString(), head, base, files, components,
    edges: graph.edges, changed, patches, quoted, modes, documents: documents.sort((a, b) => a.path.length - b.path.length).slice(0, 6), activity, focus, limitations,
  };
}

export const hashesOf = (context: RepoContext): Record<string, string> => Object.fromEntries(Object.entries(context.files).map(([file, info]) => [file, info.hash]));

/** A deterministic identity for the collected source state; includes uncommitted files. */
export function contextFingerprint(context: RepoContext): string {
  const sorted = (files: Record<string, unknown>) => Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
  const unscanned = sorted(context.quoted).filter(([file]) => context.files[file] === undefined);
  const modes = sorted(context.modes);
  return hash(JSON.stringify([context.head, sorted(context.files), ...(unscanned.length ? [unscanned] : []), ...(modes.length ? [{ modes }] : [])]));
}

/** Identifies what a path holds now, whatever its size or kind: a file, a link, or a submodule at a commit. Null when it is absent. */
async function contentHash(repo: string, file: string): Promise<string | null> {
  const absolute = path.join(repo, file);
  const info = await lstat(absolute).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT" || error.code === "ENOTDIR") return null; throw error; });
  if (info === null) return null;
  if (info.isSymbolicLink()) return `link ${await readlink(absolute)}`;
  if (info.isDirectory()) return `commit ${(await git(absolute, ["rev-parse", "--verify", "HEAD"]).catch(() => "")).trim()}`;
  if (!info.isFile()) return "special";
  const digest = createHash("sha1");
  return pipeline(createReadStream(absolute), digest).then(() => digest.digest("hex"), () => "unreadable");
}

/**
 * The paths that are not what the base has, those that the base cannot be compared with (untracked, or no base), and
 * the mode that Git gives each source path that has another mode in the base, or is new and not an ordinary file:
 * 100755 executable, 120000 link, 160000 submodule. Content hashes say nothing about it. Git ignores the executable
 * bit where `core.fileMode` is off.
 */
async function differences(repo: string, base: string | null): Promise<{ paths: string[]; added: Set<string>; modes: RepoContext["modes"] }> {
  const modes: RepoContext["modes"] = {};
  const note = (file: string, before: string, after: string) => {
    if (eligible(file) && after !== "000000" && after !== (before === "000000" ? "100644" : before)) modes[file] = after;
  };
  const tracked: string[] = [];
  // ":<old mode> <new mode> <old id> <new id> <status>", then the path.
  const raw = base === null ? [] : (await git(repo, ["diff", "--raw", "--no-renames", "-z", base, "--"])).split("\0");
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const [before = "", after = ""] = raw[index]!.slice(1).split(" ");
    tracked.push(raw[index + 1]!);
    note(raw[index + 1]!, before, after);
  }
  const listed = await git(repo, ["ls-files", "--others", "--exclude-standard", "-z", ...(base === null ? ["--cached"] : [])]);
  const added = new Set(listed.split("\0").filter(Boolean));
  const bits = (await git(repo, ["config", "--type=bool", "--default=true", "core.fileMode"])).trim() === "true";
  await Promise.all([...added].map(async (file) => {
    const info = await lstat(path.join(repo, file)).catch(() => null);
    if (info !== null) note(file, "000000", info.isSymbolicLink() ? "120000" : bits && info.isFile() && info.mode & 0o100 ? "100755" : "100644");
  }));
  return { paths: [...new Set([...tracked, ...added])].sort(), added, modes };
}

/**
 * What only Git can say about the checkout, compared with what a brief was written from: the paths that have another
 * mode, and the changed ones that neither the scan read (`scanned`) nor the brief recorded.
 */
export async function gitChanges(repo: string, base: string | null, brief: Pick<RepoContext, "quoted" | "modes">, scanned: Record<string, unknown>): Promise<{ modes: string[]; unrecorded: string[] }> {
  const { paths, modes } = await differences(repo, base);
  return {
    modes: Object.keys({ ...brief.modes, ...modes }).filter((file) => brief.modes[file] !== modes[file]),
    unrecorded: paths.filter((file) => eligible(file) && scanned[file] === undefined && !Object.hasOwn(brief.quoted, file)),
  };
}

const HASHED_AT_ONCE = 32;

async function contentHashes(repo: string, files: string[]): Promise<RepoContext["quoted"]> {
  const hashes: RepoContext["quoted"] = {};
  for (let at = 0; at < files.length; at += HASHED_AT_ONCE) {
    await Promise.all(files.slice(at, at + HASHED_AT_ONCE).map(async (file) => { hashes[file] = await contentHash(repo, file); }));
  }
  return hashes;
}

/** The paths that no longer hold what a brief recorded. */
export async function quotedChanges(repo: string, quoted: RepoContext["quoted"]): Promise<string[]> {
  const current = await contentHashes(repo, Object.keys(quoted));
  return Object.keys(quoted).filter((file) => quoted[file] !== current[file]);
}

/** Hashes of the source files a brief covers, as they are now. */
export async function sourceHashes(repo: string): Promise<Record<string, string>> {
  const hashes = Object.create(null) as Record<string, string>;
  await scanRepo(repo, { async visit(file) {
    if (eligible(file.path) && await realpath(path.join(repo, file.path)).catch(() => "") === path.join(repo, file.path)) hashes[file.path] = file.hash;
  } });
  return hashes;
}

/** Recheck the whole collected source scope, and every changed path outside it. */
export async function assertContextUnchanged(context: RepoContext): Promise<void> {
  const head = await git(context.repo, ["rev-parse", "--verify", "HEAD"]).then((value) => value.trim(), () => null);
  if (head !== context.head) throw new Error("HEAD changed during review. Run the brief again; no checkpoint was saved.");
  const scanned = await sourceHashes(context.repo);
  const files = Object.entries(scanned);
  if (files.length !== Object.keys(context.files).length || files.some(([file, current]) => context.files[file]?.hash !== current)
    || (await quotedChanges(context.repo, context.quoted)).length > 0
    || Object.values(await gitChanges(context.repo, context.base, context, scanned)).some((paths) => paths.length > 0)) {
    throw new Error("Source changed during review. Run the brief again; no checkpoint was saved.");
  }
}
