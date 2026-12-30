import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { watch, type FSWatcher } from "chokidar";

import type { EvidenceFact } from "@jevcode/contracts";

import { runGit } from "../git-run.js";
import {
  resolveCollectorConfig,
  sinkFacts,
  type CollectorContext,
  type CollectorOptions,
  type FactSink,
} from "../sink.js";
import { splitNul } from "./git.js";

export type FileChangeKind = "added" | "modified" | "deleted";

export interface FileEventInput {
  path: string;
  kind: FileChangeKind;
}

export class FileEventBuffer {
  private readonly pending = new Map<string, FileEventInput>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly delayMs: number;

  constructor(delayMs = 300) {
    this.delayMs = delayMs;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  enqueue(event: FileEventInput, onFlush: (event: FileEventInput) => void): void {
    const existingTimer = this.timers.get(event.path);
    if (existingTimer) clearTimeout(existingTimer);
    this.pending.set(event.path, event);
    const timer = setTimeout(() => {
      this.timers.delete(event.path);
      const flushed = this.pending.get(event.path);
      this.pending.delete(event.path);
      if (flushed) onFlush(flushed);
    }, this.delayMs);
    this.timers.set(event.path, timer);
  }

  flushAll(onFlush: (event: FileEventInput) => void): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    for (const event of this.pending.values()) {
      onFlush(event);
    }
    this.pending.clear();
  }
}

export function isPathInsideRoot(root: string, absPath: string): boolean {
  const rootResolved = resolve(root);
  const pathResolved = resolve(absPath);
  if (pathResolved === rootResolved) return false;
  const rel = relative(rootResolved, pathResolved);
  return !rel.startsWith("..") && !isAbsolute(rel);
}

export function toRelativePath(root: string, absPath: string): string | null {
  if (!isPathInsideRoot(root, absPath)) return null;
  const rel = relative(resolve(root), resolve(absPath));
  return rel.split(sep).join("/") || null;
}

export interface FileWatcherOptions extends CollectorOptions {
  debounceMs?: number;
  ignoreInitial?: boolean;
}

export interface FileWatcher {
  readonly repoRoot: string;
  readonly sink: FactSink;
  readonly facts: readonly EvidenceFact[];
  readonly violations: number;
  start(): void;
  ready(): Promise<void>;
  handle(absPath: string, kind: FileChangeKind): void;
  stop(): Promise<void>;
}

export function createFileWatcher(
  repoRoot: string,
  opts: FileWatcherOptions = {},
): FileWatcher {
  const cfg = resolveCollectorConfig(repoRoot, opts);
  const ctx: CollectorContext = cfg.ctx;
  const debounceMs = opts.debounceMs ?? 300;
  const ignoreInitial = opts.ignoreInitial ?? true;
  const buffer = new FileEventBuffer(debounceMs);
  // Absolute paths that Git ignores. The watcher never opens them.
  const ignoredPaths = new Set<string>();
  let flushed: FileEventInput[] = [];
  let emitting: Promise<void> = Promise.resolve();
  let running = false;
  let watcher: FSWatcher | null = null;
  let readyPromise: Promise<void> | null = null;
  let violations = 0;

  const emit = (event: FileEventInput): void => {
    const fact: EvidenceFact = {
      type: "file_changed",
      repoId: ctx.repoId,
      sessionId: ctx.sessionId,
      path: event.path,
      kind: event.kind,
      ts: cfg.now(),
    };
    cfg.sink.push(fact);
  };

  const isIgnored = (absPath: string): boolean => {
    for (let path = resolve(absPath); isPathInsideRoot(repoRoot, path); path = dirname(path)) {
      if (ignoredPaths.has(path)) return true;
    }
    return false;
  };

  /** The events whose file Git does not ignore. A tracked file is never ignored. */
  const visible = async (events: readonly FileEventInput[]): Promise<readonly FileEventInput[]> => {
    const names = new Set<string>();
    for (const { path } of events) {
      names.add(path);
      for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1)) names.add(path.slice(0, end + 1));
    }
    let output: string;
    try {
      output = await runGit(repoRoot, ["check-ignore", "-z", "--stdin"], { input: [...names].join("\0"), timeout: 60_000 });
    } catch {
      // Exit code 1: nothing is ignored. Any other failure, such as a folder without Git, hides nothing.
      return events;
    }
    const ignored = new Set(splitNul(output));
    // A folder made during the session, such as a new virtual environment: open no more of its files.
    for (const name of ignored) if (name.endsWith("/")) ignoredPaths.add(resolve(repoRoot, name));
    return events.filter((event) => !ignored.has(event.path));
  };

  /** Events that arrive while Git answers wait for the next question, so there is one per batch. */
  const onFlush = (event: FileEventInput): void => {
    flushed.push(event);
    if (flushed.length > 1) return;
    emitting = emitting.then(async () => {
      const batch = flushed;
      flushed = [];
      for (const visibleEvent of await visible(batch)) emit(visibleEvent);
    });
  };

  const open = async (): Promise<void> => {
    const listed = await runGit(
      repoRoot,
      ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
      { maxBuffer: 64 * 1024 * 1024, timeout: 60_000 },
    ).catch(() => "");
    for (const name of splitNul(listed)) ignoredPaths.add(resolve(repoRoot, name));
    if (!running || watcher) return;
    const opened = watch(resolve(repoRoot), {
      ignoreInitial,
      // Git does not look behind a link either.
      followSymlinks: false,
      ignored: [
        /(^|[\\/])\.git([\\/]|$)/,
        /(^|[\\/])node_modules([\\/]|$)/,
        /(^|[\\/])\.jevcode([\\/]|$)/,
        isIgnored,
      ],
    });
    watcher = opened;
    opened.on("add", (path) => handle(path, "added"));
    opened.on("change", (path) => handle(path, "modified"));
    opened.on("unlink", (path) => handle(path, "deleted"));
    await new Promise<void>((resolveReady) => opened.once("ready", resolveReady));
  };

  const handle = (absPath: string, kind: FileChangeKind): void => {
    const relPath = toRelativePath(repoRoot, absPath);
    if (relPath === null) {
      violations++;
      return;
    }
    buffer.enqueue({ path: relPath, kind }, onFlush);
  };

  return {
    repoRoot,
    sink: cfg.sink,
    get facts(): readonly EvidenceFact[] {
      return sinkFacts(cfg.sink);
    },
    get violations(): number {
      return violations;
    },
    start(): void {
      if (running) return;
      running = true;
      readyPromise = open();
    },
    ready(): Promise<void> {
      return readyPromise ?? Promise.resolve();
    },
    handle,
    async stop(): Promise<void> {
      running = false;
      const active = watcher;
      watcher = null;
      if (active) await active.close();
      buffer.flushAll(onFlush);
      await emitting;
    },
  };
}
