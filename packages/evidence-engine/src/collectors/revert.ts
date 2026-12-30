import type { EvidenceFact } from "@jevcode/contracts";

import {
  resolveCollectorConfig,
  sinkFacts,
  type CollectorContext,
  type CollectorOptions,
  type FactSink,
} from "../sink.js";
import { defaultGitExec, splitNul, type GitExec } from "./git.js";

/**
 * True for a reflog message that can undo commits: a reset, or a checkout of a
 * commit. A rebase is not one, because it keeps the commits, and aborting it
 * brings them back.
 */
export function isRevertEntry(message: string): boolean {
  return /^reset: moving to\s/.test(message) || /^checkout: moving from\s+.+?\s+to\s+[0-9a-f]{7,40}\s*$/.test(message);
}

interface ReflogEntry {
  /** The commit that HEAD moved to. */
  commit: string;
  message: string;
  id: string;
}

export interface RevertDetectorOptions extends CollectorOptions {
  execGit?: GitExec;
  reflogLines?: number;
}

export interface RevertDetector {
  readonly sink: FactSink;
  readonly facts: readonly EvidenceFact[];
  /** Reports the work undone since the last check. The first check only notes where the reflog stands. */
  check(): Promise<EvidenceFact[]>;
  observeReset(files: readonly string[]): EvidenceFact | null;
}

export function createRevertDetector(
  repoPath: string,
  opts: RevertDetectorOptions = {},
): RevertDetector {
  const cfg = resolveCollectorConfig(repoPath, opts);
  const ctx: CollectorContext = cfg.ctx;
  const execGit = opts.execGit ?? defaultGitExec();
  const reflogLines = opts.reflogLines ?? 20;

  const emit = (files: readonly string[]): EvidenceFact | null => {
    const unique = [...new Set(files)].filter((file) => file.length > 0);
    if (unique.length === 0) return null;
    const fact: EvidenceFact = {
      type: "revert_detected",
      repoId: ctx.repoId,
      sessionId: ctx.sessionId,
      files: unique,
      ts: cfg.now(),
    };
    cfg.sink.push(fact);
    return fact;
  };

  let newestSeen: string | undefined;

  const list = async (args: string[]): Promise<string[]> =>
    splitNul(await execGit(args, { cwd: repoPath, allowFailure: true }));

  /** Newest first, with one entry more than is examined, because a move starts at the entry before it. */
  const readReflog = async (): Promise<ReflogEntry[]> => {
    const output = await execGit(["reflog", `-${reflogLines + 1}`, "--date=unix", "--format=%H%x09%gd%x09%gs"], { cwd: repoPath }).catch(
      (error: unknown) => {
        if (String(error).includes("does not have any commits yet")) return "";
        throw error;
      },
    );
    return output.split("\n").filter((line) => line !== "").map((id) => {
      const [commit = "", , ...message] = id.split("\t");
      return { commit, message: message.join("\t"), id };
    });
  };

  return {
    sink: cfg.sink,
    get facts(): readonly EvidenceFact[] {
      return sinkFacts(cfg.sink);
    },
    async check(): Promise<EvidenceFact[]> {
      const entries = await readReflog();
      const previous = newestSeen;
      newestSeen = entries[0]?.id ?? "";
      if (previous === undefined) return [];
      const known = entries.findIndex((entry) => entry.id === previous);
      const facts: EvidenceFact[] = [];
      for (let i = (known === -1 ? entries.length : known) - 1; i >= 0; i--) {
        const entry = entries[i];
        const from = entries[i + 1];
        if (entry === undefined || from === undefined || !isRevertEntry(entry.message)) continue;
        // The files of the commits that this move left behind. None when it moved nowhere or forward.
        const undone = await list(["log", "--format=", "--name-only", "-z", "--no-renames", `${entry.commit}..${from.commit}`]);
        if (undone.length === 0) continue;
        // A soft or mixed reset leaves the work in the folder.
        const kept = new Set([
          ...(await list(["diff", "--name-only", "-z", "--no-renames", entry.commit])),
          ...(await list(["ls-files", "--others", "--exclude-standard", "-z"])),
        ]);
        const fact = emit(undone.filter((file) => !kept.has(file)));
        if (fact !== null) facts.push(fact);
      }
      return facts;
    },
    observeReset(files: readonly string[]): EvidenceFact | null {
      return emit(files);
    },
  };
}
