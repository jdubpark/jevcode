import { runGit } from "@jevcode/evidence-engine/git-run";

import { IpcError } from "../shared/errors.js";

export interface GitRepoInfo {
  gitRoot: string;
  branch: string;
  baseCommit: string;
}

async function probe(cwd: string, args: string[]): Promise<string> {
  try {
    return (await runGit(cwd, args, { timeout: 10_000 })).trim();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new IpcError("NOT_A_GIT_REPO", `git failed in ${cwd}: ${message}`);
  }
}

export async function probeGitRepo(candidatePath: string): Promise<GitRepoInfo> {
  const inside = await probe(candidatePath, ["rev-parse", "--is-inside-work-tree"]);
  if (inside !== "true") {
    throw new IpcError(
      "NOT_A_GIT_REPO",
      `${candidatePath} is not inside a git work tree`,
    );
  }
  const gitRoot = await probe(candidatePath, ["rev-parse", "--show-toplevel"]);
  const branch = await probe(candidatePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const baseCommit = await probe(candidatePath, ["rev-parse", "HEAD"]);
  return { gitRoot, branch, baseCommit };
}
