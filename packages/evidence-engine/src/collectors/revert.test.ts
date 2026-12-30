import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createRevertDetector, isRevertEntry } from "./revert.js";

describe("isRevertEntry", () => {
  it("accepts a reset and a checkout of a commit", () => {
    expect(isRevertEntry("reset: moving to HEAD~1")).toBe(true);
    expect(isRevertEntry("checkout: moving from main to deadbeef")).toBe(true);
  });

  it("ignores commits, branch checkouts and rebases", () => {
    expect(isRevertEntry("commit: reset: moving to HEAD~1")).toBe(false);
    expect(isRevertEntry("checkout: moving from main to feature/x")).toBe(false);
    expect(isRevertEntry("rebase (finish): returning to refs/heads/main")).toBe(false);
    expect(isRevertEntry("rebase (abort): returning to refs/heads/main")).toBe(false);
  });
});

describe("createRevertDetector", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** A repository with one commit per file: a.ts, b.ts, c.ts. */
  function repository(files = ["a.ts", "b.ts", "c.ts"]) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "jevcode-revert-")));
    roots.push(root);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
      });
    const commit = (file: string, text = file) => {
      writeFileSync(join(root, file), `${text}\n`);
      git("add", "-A");
      git("commit", "-q", "-m", `change ${file}`);
    };
    git("init", "-q", "-b", "main", "--template=");
    for (const file of files) commit(file);
    const detector = createRevertDetector(root, { repoId: "repo-1", sessionId: "sess-1", now: () => "2026-01-01T00:00:00.000Z" });
    const check = async () => (await detector.check()).map((fact) => (fact.type === "revert_detected" ? fact.files : []));
    return { git, commit, detector, check };
  }

  it("ignores a stash, a reset and a rebase that the reflog already held", async () => {
    const { git, commit, detector, check } = repository();
    writeFileSync(join(roots[0]!, "a.ts"), "edited\n");
    git("stash", "push", "-q");
    git("stash", "pop", "-q");
    git("add", "-A");
    git("reset", "-q", "--keep", "HEAD");
    git("checkout", "-q", "-b", "side", "HEAD~1");
    git("rebase", "-q", "--autostash", "main");
    commit("d.ts");
    for (let i = 0; i < 3; i++) expect(await check()).toEqual([]);
    expect(detector.facts).toEqual([]);
  });

  it("reports each reset of the session once, with the files of every commit it undid", async () => {
    const { git, commit, detector, check } = repository();
    await check();
    git("reset", "-q", "--keep", "HEAD~2");
    commit("d.ts");
    expect(await check()).toEqual([["c.ts", "b.ts"]]);
    expect(await check()).toEqual([]);
    git("checkout", "-q", git("rev-parse", "HEAD~1").trim());
    expect(await check()).toEqual([["d.ts"]]);
    expect(detector.facts).toHaveLength(2);
    expect(detector.facts[0]).toMatchObject({ type: "revert_detected", repoId: "repo-1", sessionId: "sess-1" });
  });

  it("reports nothing when the work is still in the folder, or when the branch only moved forward", async () => {
    const { git, check } = repository();
    await check();
    const tip = git("rev-parse", "HEAD").trim();
    git("reset", "-q", "--soft", "HEAD~1");
    expect(await check()).toEqual([]);
    git("reset", "-q", "--mixed", "HEAD~1");
    expect(await check()).toEqual([]);
    rmSync(join(roots[0]!, "b.ts"));
    rmSync(join(roots[0]!, "c.ts"));
    git("reset", "-q", "--keep", tip);
    expect(await check()).toEqual([]);
  });

  it("starts in a repository without a commit", async () => {
    const { git, commit, check } = repository([]);
    expect(await check()).toEqual([]);
    commit("a.ts");
    commit("b.ts");
    expect(await check()).toEqual([]);
    git("reset", "-q", "--keep", "HEAD~1");
    expect(await check()).toEqual([["b.ts"]]);
  });

  it("supports direct reset observation", () => {
    const detector = createRevertDetector("/repo");
    expect(detector.observeReset(["src/a.ts", "src/a.ts", ""])).toMatchObject({ files: ["src/a.ts"] });
  });
});
