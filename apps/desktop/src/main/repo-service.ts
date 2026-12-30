import type { JevcodeDb, RepositoryRecord, SessionRecord } from "@jevcode/storage";

import { probeGitRepo } from "./git.js";
import type { GitRepoInfo } from "./git.js";

export interface OpenedRepo {
  repo: RepositoryRecord;
  session: SessionRecord;
  info: GitRepoInfo;
}

/**
 * Opens the repository and returns its draft session: the one that waits for a task. A repository keeps one draft
 * session; opening it again reuses that session with the current commit and branch, so opens do not pile up empty
 * sessions.
 */
export async function openRepoByPath(
  db: JevcodeDb,
  candidatePath: string,
): Promise<OpenedRepo> {
  const info = await probeGitRepo(candidatePath);
  const repo = db.upsertRepository({
    path: info.gitRoot,
    gitRoot: info.gitRoot,
    branch: info.branch,
    baseCommit: info.baseCommit,
  });
  const draft = db.findDraftSession(repo.id);
  if (draft === undefined) {
    const session = db.createSession({
      repoId: repo.id,
      baseCommit: info.baseCommit,
      branch: info.branch,
    });
    return { repo, session, info };
  }
  db.setSessionBase(draft.id, info.baseCommit, info.branch);
  return { repo, session: { ...draft, baseCommit: info.baseCommit, branch: info.branch }, info };
}
