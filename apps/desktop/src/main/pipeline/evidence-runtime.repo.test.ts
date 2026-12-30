import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { EvidenceFact } from "@jevcode/contracts";
import { DegradeClient } from "@jevcode/jev-router";
import { openDb } from "@jevcode/storage";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createEvidenceSession, gitDiffFiles } from "./evidence-runtime.js";
import { PipelineRuntime } from "./pipeline-runtime.js";

const roots: string[] = [];
afterEach(() => {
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
    await session.start();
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
