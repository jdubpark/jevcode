import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { isTraceRowType, type EvidenceFact, type TraceRow } from "@jevcode/contracts";
import { DegradeClient } from "@jevcode/jev-router";
import { openDb } from "@jevcode/storage";
import { foldRows } from "@jevcode/trace-viewer/model";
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

describe("PipelineRuntime stores no secret that the agent, a command or a record shows", () => {
  it("redacts events, facts, decisions and what is built from them, and still reads the raw test output", async () => {
    const { root, git } = repository({ "README.md": "1\n" });
    const session = await mockSession(root, git("rev-parse", "HEAD"));
    const secret = "Zx9mQ7planted";
    const base = { sessionId: "sess-1", ts: "2026-12-30T10:00:00.000Z" };
    try {
      for (const record of [
        { ...base, type: "agent_message", role: "assistant", text: `The file says db_password: ${secret}` },
        { ...base, type: "agent_reasoning", text: `I log in with DB_PASSWORD=${secret}` },
        { ...base, type: "tool_started", tool: "db.query", input: JSON.stringify({ password: secret }) },
        { ...base, type: "tool_completed", tool: "db.query", output: JSON.stringify({ password: secret }) },
        { ...base, type: "approval_requested", command: `DB_PASSWORD=${secret} ./migrate`, rationale: `needs db_password: ${secret}` },
        { ...base, type: "command_completed", command: "cat config.yml", exitCode: 0, stdout: `db_password: ${secret}\n`, stderr: `db_password: ${secret}\n` },
        {
          ...base, type: "command_completed", command: `DB_PASSWORD=${secret} pytest -q`, exitCode: 1, stderr: "",
          stdout: `FAILED tests/test_a.py::test_bad - AssertionError: db_password: ${secret}\n1 failed in 0.05s\n`,
        },
        { ...base, type: "symbol_delta", repoId: "repo-1", path: "src/a.ts", added: [{ name: "dbPassword", kind: "variable", signature: `const dbPassword = "${secret}"`, startLine: 1, endLine: 1 }], removed: [], modified: [] },
        {
          id: "dec-1", sessionId: "sess-1", title: `Keep db_password: ${secret}?`, context: `db_password: ${secret}`, severity: "optional",
          options: [{ id: "yes", label: "Yes", description: `db_password: ${secret}` }], affectedChangeUnits: [], evidence: [], status: "open",
        },
      ]) {
        session.runtime.ingestRecord("sess-1", record as never);
      }
      await session.completeTurn();
      expect(session.runtime.getIngestFailures("sess-1")).toBe(0);
      expect(session.pushed.length).toBeGreaterThan(8);
      expect(JSON.stringify(session.pushed)).not.toContain(secret);

      const holding = ["test.db", "test.db-wal"].filter((name) => readFileSync(path.join(root, ".git", name)).includes(secret));
      expect(holding).toEqual([]);

      const facts = session.db.listEvents("sess-1").filter((row) => row.type === "evidence_fact")
        .map((row) => JSON.parse(row.payloadJson) as EvidenceFact);
      expect(facts.map((fact) => fact.type)).toEqual(expect.arrayContaining(["symbol_delta", "command_executed", "test_result"]));
      const failures = facts.flatMap((fact) => (fact.type === "test_result" ? fact.failures : []));
      expect(failures).toEqual([expect.objectContaining({ message: expect.stringContaining("[REDACTED:") as unknown })]);
    } finally {
      await session.close();
    }
  }, 40_000);
});

/** A mock session in the repository. The agent makes its edits in `onStart`, the moment it runs. */
async function mockSession(root: string, baseCommit: string, onStart: () => void = () => {}, onEnd: () => void = () => {}) {
  const db = openDb({ dbPath: path.join(root, ".git", "test.db") });
  db.upsertRepository({ id: "repo-1", path: root, gitRoot: root, branch: "main", baseCommit });
  db.createSession({ id: "sess-1", repoId: "repo-1", prompt: "demo" });
  const states: Record<string, unknown>[] = [];
  const pushed: unknown[] = [];
  const runtime = new PipelineRuntime({
    db,
    emit: (channel, payload) => {
      pushed.push(payload);
      if (channel === "session:state") states.push(payload as Record<string, unknown>);
      if (channel === "agent:event" && (payload as { type: string }).type === "agent_started") onStart();
      if (channel === "agent:state" && ["completed", "paused"].includes((payload as { state: string }).state)) onEnd();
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
    db, runtime, states, pushed,
    changed: () => filesOf(facts(), "git_hunk").sort(),
    state: () => db.getSession("sess-1")?.state,
    agentCompletes: () => runtime.ingestRecord("sess-1", { type: "agent_completed", sessionId: "sess-1", ts: new Date().toISOString() }),
    // What Codex reports once its process has stopped after a Pause.
    agentPauses: () => runtime.ingestRecord("sess-1", { type: "agent_interrupted", reason: "interrupt", sessionId: "sess-1", ts: new Date().toISOString() }),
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

type MockSession = Awaited<ReturnType<typeof mockSession>>;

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

  it("counts a file's lines from the start of the session, as Show exact diff does, also after the agent commits", async () => {
    const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index}\n`).join("");
    const { root, git, write } = repository({ "src/a.ts": lines(1), "src/b.ts": lines(1) });
    const session = await mockSession(root, git("rev-parse", "HEAD"));
    const shown = async () => {
      await session.runtime.showExactDiff("sess-1", ["src/a.ts"]);
      const spec = session.db.listUiSnapshots("sess-1").find((snapshot) => snapshot.surfaceId.startsWith("diff"))?.spec as { elements: Record<string, { props: { diff: string } }> };
      const diff = Object.values(spec.elements)[0]?.props.diff ?? "";
      const count = (side: "+" | "-") => diff.split("\n").filter((line) => line.startsWith(side) && !line.startsWith(side.repeat(3))).length;
      const rows = session.db.listEvents("sess-1", { limit: 1_000 }).filter((row) => isTraceRowType(row.type))
        .map(({ seq, type, ts, payloadJson }) => ({ seq, type, ts, payload: JSON.parse(payloadJson) as unknown }) as TraceRow);
      const meta = { sessionId: "sess-1", repoId: "repo-1", repoName: "", prompt: "demo", state: "completed" as const, startedAt: "", endedAt: null };
      const trace = foldRows({ ...meta, lastEventSeq: rows.at(-1)?.seq ?? 0 }, rows, { live: false });
      const file = trace.entities.find((entity) => entity.path === "src/a.ts");
      return {
        exact: `+${count("+")} -${count("-")}`,
        trace: `+${file?.added} -${file?.removed}`,
        steps: trace.steps.filter((step) => step.edit?.path === "src/a.ts" && step.edit.diffSeq !== undefined && step.noise === null).map((step) => `+${step.edit?.added} -${step.edit?.removed}`),
      };
    };
    const turn = async (count: number) => {
      write("src/a.ts", lines(count));
      await session.completeTurn();
      git("commit", "-q", "-a", "-m", `agent ${count}`);
    };
    try {
      await turn(41);
      expect(await shown()).toMatchObject({ exact: "+40 -0", trace: "+40 -0", steps: ["+40 -0"] });
      await session.runtime.resume("sess-1");
      await turn(42);
      // The step of each turn shows what that turn changed.
      expect(await shown()).toEqual({ exact: "+41 -0", trace: "+41 -0", steps: ["+40 -0", "+1 -0"] });
      await session.runtime.resume("sess-1");
      await turn(1);
      expect(await shown()).toMatchObject({ exact: "+0 -0", trace: "+0 -0", steps: ["+40 -0", "+1 -0", "+0 -41"] });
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

describe("PipelineRuntime announces the end of a turn once its last evidence is read", () => {
  it.each([
    ["the agent completes", "completed", (session: MockSession) => session.agentCompletes()],
    ["Codex reports that it stopped for a Pause", "paused", (session: MockSession) => session.agentPauses()],
    ["the person pauses an agent that reports nothing", "paused", (session: MockSession) => void session.runtime.interrupt("sess-1")],
  ])("is finishing until then, so an edit made on the announcement is not the agent's: %s", async (_name, end, stop) => {
    const { root, git, write } = repository({ "README.md": "1\n" });
    const session = await mockSession(root, git("rev-parse", "HEAD"), undefined, () => write("src/person.ts", "1\n"));
    try {
      write("src/agent.ts", "1\n");
      stop(session);
      await vi.waitFor(() => expect(session.states.at(-1)).toMatchObject({ state: "running", finishing: true }), { timeout: 10_000, interval: 1 });
      expect(session.state()).toBe("running");
      await vi.waitFor(() => expect(session.states.at(-1)?.["state"]).toBe(end), { timeout: 10_000 });
      expect(session.states.at(-1)).not.toHaveProperty("finishing");
      await new Promise((resolve) => setTimeout(resolve, 600));
      await session.runtime.syncAll();
      expect(session.changed()).toEqual(["src/agent.ts"]);
    } finally {
      await session.close();
    }
  }, 40_000);

  it("keeps the end when the session is stopped or the app quits meanwhile, and drops it when the next message runs", async () => {
    const { root, git } = repository({ "README.md": "1\n" });
    const session = await mockSession(root, git("rev-parse", "HEAD"));
    const started = () =>
      session.runtime.ingestRecord("sess-1", { type: "agent_started", sessionId: "sess-1", prompt: "next", ts: new Date().toISOString() });
    try {
      session.agentCompletes();
      started();
      expect(session.states.at(-1)).toMatchObject({ state: "running" });
      expect(session.states.at(-1)).not.toHaveProperty("finishing");
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(session.state()).toBe("running");

      session.agentCompletes();
      await session.runtime.stopSession("sess-1", { teardown: false });
      expect(session.state()).toBe("completed");
      expect(session.db.listAgentEvents("sess-1").some((event) => event.type === "agent_interrupted")).toBe(false);
    } finally {
      await session.close();
    }

    const other = repository({ "README.md": "1\n" });
    const quitting = await mockSession(other.root, other.git("rev-parse", "HEAD"));
    quitting.agentCompletes();
    quitting.runtime.shutdown();
    expect(quitting.state()).toBe("completed");
    quitting.db.close();

    // A session that is being paused is stored as paused, so it can still go on.
    const third = repository({ "README.md": "1\n" });
    const pausing = await mockSession(third.root, third.git("rev-parse", "HEAD"));
    pausing.agentPauses();
    pausing.runtime.shutdown();
    expect(pausing.db.getSession("sess-1")).toMatchObject({ state: "paused", endedAt: null });
    expect(pausing.db.getSession("sess-1")?.executionClaimTs).not.toBeNull();
    pausing.db.close();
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
