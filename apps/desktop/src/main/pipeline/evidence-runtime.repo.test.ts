import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { EvidenceFact } from "@jevcode/contracts";
import { DegradeClient } from "@jevcode/jev-router";
import { openDb } from "@jevcode/storage";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildSessionState } from "../session-service.js";
import { createEvidenceSession, gitDiffFiles } from "./evidence-runtime.js";
import { PipelineRuntime } from "./pipeline-runtime.js";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repository(files: Record<string, string>) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "jevcode-evidence-")));
  roots.push(root);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
    }).trim();
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  git("init", "-q", "-b", "main", "--template=");
  for (const [file, text] of Object.entries(files)) write(file, text);
  git("add", "-A");
  git("commit", "-q", "-m", "start");
  return { root, git, write };
}

const filesOf = (facts: readonly EvidenceFact[], type: EvidenceFact["type"]) =>
  facts.flatMap((fact) => (fact.type !== type ? [] : fact.type === "git_hunk" ? [fact.file] : fact.type === "revert_detected" ? fact.files : []));

describe("createEvidenceSession in a repository", () => {
  it("stays silent about earlier edits and an old stash, then reports one reset once", async () => {
    const { root, git, write } = repository({ "src/a.ts": "1\n", "src/b.ts": "1\n" });
    write("src/a.ts", "2\n");
    git("stash", "push", "-q");
    git("stash", "pop", "-q");
    git("commit", "-q", "-a", "-m", "second");
    write("src/b.ts", "user\n");
    const facts: EvidenceFact[] = [];
    const session = createEvidenceSession({
      repoId: "repo-1",
      sessionId: "sess-1",
      repoPath: root,
      sink: { push: (fact) => void facts.push(fact) },
      pollGitMs: 100,
      log: () => {},
    });
    await session.begin();
    try {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(facts).toEqual([]);
      write("src/new/c.ts", "1\n");
      await vi.waitFor(() => expect(filesOf(facts, "git_hunk")).toEqual(["src/new/c.ts"]), { timeout: 10_000 });
      git("reset", "-q", "--keep", "HEAD~1");
      await vi.waitFor(() => expect(filesOf(facts, "revert_detected")).toEqual(["src/a.ts"]), { timeout: 10_000 });
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(filesOf(facts, "revert_detected")).toEqual(["src/a.ts"]);
    } finally {
      await session.stop();
    }
  }, 40_000);
});

describe("gitDiffFiles", () => {
  it("shows a new file and an edit that was committed since the session started", async () => {
    const { root, git, write } = repository({ "a.ts": "1\n" });
    const base = git("rev-parse", "HEAD");
    write("a.ts", "2\n");
    git("commit", "-q", "-a", "-m", "agent");
    write("new/docs \u00e9.md", "hello\n");
    const diff = await gitDiffFiles(root, ["a.ts", "new/docs \u00e9.md"], base);
    expect(diff).toContain("-1\n+2\n");
    expect(diff).toContain("+hello\n");
  });
});

describe("PipelineRuntime showExactDiff", () => {
  it("stores no secret, no secret file and no more text than the collector keeps", async () => {
    const { root, write } = repository({ "a.ts": "1\n" });
    write("config.yml", "db_password: Zx9mQ7planted\n");
    write(".env.local", "PLAIN_NAME=plantedEnvValue\n");
    write("big.txt", "a line of text\n".repeat(20_000));
    const db = openDb({ dbPath: path.join(root, ".git", "test.db") });
    db.upsertRepository({ id: "repo-1", path: root, gitRoot: root, branch: "main", baseCommit: "older" });
    db.createSession({ id: "sess-1", repoId: "repo-1", prompt: "demo" });
    const runtime = new PipelineRuntime({ db, emit: () => {}, evidence: false, jevClient: new DegradeClient(), log: () => {} });
    await runtime.startSession({ sessionId: "sess-1", repoId: "repo-1", repoPath: root, prompt: "demo", agentMode: "replay" });
    try {
      await runtime.showExactDiff("sess-1", ["config.yml", ".env.local", "big.txt"]);
      const [stored] = db.listEvents("sess-1").filter((row) => row.type === "ui_snapshot").map((row) => row.payloadJson);
      expect(stored).toContain("db_password");
      expect(stored).not.toContain("Zx9mQ7planted");
      expect(stored).toContain(".env.local");
      expect(stored).not.toContain("plantedEnvValue");
      expect(stored?.length).toBeLessThan(50_000);
    } finally {
      await runtime.stopSession("sess-1");
      db.close();
    }
  });
});

/** A mock session in the repository. The agent makes its edits in `onStart`, the moment it runs. */
async function mockSession(root: string, baseCommit: string, onStart: () => void = () => {}) {
  const db = openDb({ dbPath: path.join(root, ".git", "test.db") });
  db.upsertRepository({ id: "repo-1", path: root, gitRoot: root, branch: "main", baseCommit });
  db.createSession({ id: "sess-1", repoId: "repo-1", prompt: "demo" });
  const states: Record<string, unknown>[] = [];
  const runtime = new PipelineRuntime({
    db,
    emit: (channel, payload) => {
      if (channel === "session:state") states.push(payload as Record<string, unknown>);
      if (channel === "agent:event" && (payload as { type: string }).type === "agent_started") onStart();
    },
    jevClient: new DegradeClient(),
    log: () => {},
  });
  await runtime.startSession({
    sessionId: "sess-1", repoId: "repo-1", repoPath: root, prompt: "demo", baseCommit, agentMode: "mock",
    mockScript: { sessionId: "sess-1", repoPath: root, cwd: root, prompt: "demo", entries: [] },
  });
  const facts = () =>
    db.listEvents("sess-1").filter((row) => row.type === "evidence_fact").map((row) => JSON.parse(row.payloadJson) as EvidenceFact);
  return {
    db, runtime, states,
    changed: () => filesOf(facts(), "git_hunk").sort(),
    completeTurn: async () => {
      runtime.ingestRecord("sess-1", { type: "agent_completed", sessionId: "sess-1", ts: new Date().toISOString() });
      await runtime.syncAll();
    },
    close: async () => {
      await runtime.stopSession("sess-1");
      db.close();
    },
  };
}

describe("PipelineRuntime collects evidence for the agent's turns only", () => {
  it("reads the last edits of a turn, ignores the person's edits after it, and starts the next turn afresh", async () => {
    const { root, git, write } = repository({ "README.md": "1\n" });
    const session = await mockSession(root, git("rev-parse", "HEAD"));
    try {
      write("src/agent-1.ts", "1\n");
      await session.completeTurn();
      expect(session.changed()).toEqual(["src/agent-1.ts"]);
      expect(session.db.listChangeUnits("sess-1").flatMap((unit) => unit.files)).toEqual(["src/agent-1.ts"]);

      write("src/person.ts", "1\n");
      await session.runtime.resume("sess-1");
      write("src/agent-2.ts", "1\n");
      await session.completeTurn();
      expect(session.changed()).toEqual(["src/agent-1.ts", "src/agent-2.ts"]);
    } finally {
      await session.close();
    }
  }, 40_000);

  it("keeps what the agent changed right before a Stop, in the facts and in the change units", async () => {
    const { root, git, write } = repository({ "README.md": "1\n" });
    const session = await mockSession(root, git("rev-parse", "HEAD"));
    try {
      write("src/agent.ts", "1\n");
      await session.runtime.stopSession("sess-1", { teardown: false });
      expect(session.changed()).toEqual(["src/agent.ts"]);
      expect(session.db.listChangeUnits("sess-1").flatMap((unit) => unit.files)).toEqual(["src/agent.ts"]);

      write("src/person.ts", "1\n");
      await session.runtime.resume("sess-1");
      await session.completeTurn();
      expect(session.changed()).toEqual(["src/agent.ts"]);
    } finally {
      await session.close();
    }
  }, 40_000);

  it("shows every change made after the start, and says so, when Git could not be read before it", async () => {
    const { root, write, git } = repository({ "src/person.ts": "1\n", "src/agent.ts": "1\n", "src/committed.ts": "1\n" });
    write("src/person.ts", "person\n");
    const baseCommit = git("rev-parse", "HEAD");
    // A git that fails until the agent has started.
    const bin = path.join(root, ".git", "bin");
    const works = path.join(root, ".git", "git-works");
    const real = execFileSync("/usr/bin/which", ["git"], { encoding: "utf8" }).trim();
    write(".git/bin/git", `#!/bin/sh\n[ -e "${works}" ] || exit 128\nexec "${real}" "$@"\n`);
    chmodSync(path.join(bin, "git"), 0o755);
    vi.stubEnv("PATH", `${bin}:${process.env["PATH"]}`);
    const session = await mockSession(root, baseCommit, () => {
      writeFileSync(works, "");
      write("src/agent.ts", "agent\n");
      write("src/committed.ts", "agent\n");
      git("commit", "-q", "-m", "agent", "src/committed.ts");
    });
    try {
      await session.completeTurn();
      expect(session.changed()).toEqual(["src/agent.ts", "src/committed.ts", "src/person.ts"]);
      expect(session.states.at(-1)).toMatchObject({ baselineMissing: true });
      // Also when the session is opened again after a restart.
      const reopened = buildSessionState(session.db, "sess-1", { resumable: false, agentThreadId: null });
      expect(reopened).toMatchObject({ baselineMissing: true });
    } finally {
      await session.close();
    }
  }, 40_000);
});

describe("PipelineRuntime evidence baseline", () => {
  it("never names a file that only the user changed, and catches the agent's first edit", async () => {
    const { root, write } = repository({ "src/a-user.ts": "1\n", "src/b-agent.ts": "1\n" });
    write("src/a-user.ts", "user\n");
    const db = openDb({ dbPath: path.join(root, ".git", "test.db") });
    db.upsertRepository({ id: "repo-1", path: root, gitRoot: root, branch: "main", baseCommit: "older" });
    db.createSession({ id: "sess-1", repoId: "repo-1", prompt: "demo" });
    const runtime = new PipelineRuntime({
      db,
      // The agent edits its file the moment it runs.
      emit: (_channel, payload) => {
        if (JSON.stringify(payload)?.includes('"agent_started"')) write("src/b-agent.ts", "agent\n");
      },
      jevClient: new DegradeClient(),
      log: () => {},
    });
    const event = { type: "agent_started" as const, sessionId: "sess-1", prompt: "demo", ts: "2026-12-30T00:00:00.000Z" };
    await runtime.startSession({
      sessionId: "sess-1",
      repoId: "repo-1",
      repoPath: root,
      prompt: "demo",
      agentMode: "mock",
      mockScript: { sessionId: "sess-1", repoPath: root, cwd: root, prompt: "demo", entries: [{ kind: "agent", event }] },
    });
    try {
      const facts = () => db.listEvents("sess-1").filter((row) => row.type === "evidence_fact").map((row) => JSON.parse(row.payloadJson) as EvidenceFact);
      await vi.waitFor(() => expect(filesOf(facts(), "git_hunk")).toEqual(["src/b-agent.ts"]), { timeout: 20_000, interval: 200 });
      await runtime.syncAll();
      expect(db.listChangeUnits("sess-1").flatMap((unit) => unit.files)).toEqual(["src/b-agent.ts"]);
    } finally {
      await runtime.stopSession("sess-1");
      db.close();
    }
  }, 40_000);
});
