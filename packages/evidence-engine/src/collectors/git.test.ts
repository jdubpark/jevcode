import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { EvidenceFact } from "@jevcode/contracts";
import { afterEach, describe, expect, it } from "vitest";

import {
  createGitCollector,
  defaultGitExec,
  isSafeRelativePath,
  parsePorcelain,
  STATUS_ARGS,
  type GitExec,
} from "./git.js";

type GitHunkFact = Extract<EvidenceFact, { type: "git_hunk" }>;

function fakeGit(responses: Record<string, string>): GitExec {
  return async (args) => {
    if (args.includes("--numstat")) {
      // One call for every tracked file: all counts, then all patches.
      const files = args.slice(args.indexOf("--") + 1).map((file) => file.replace(":(literal)", ""));
      const counts = files.map((file) => `${responses[`diff --numstat HEAD -- ${file}`]}\0`);
      return `${counts.join("")}\0${files.map((file) => responses[`diff HEAD -- ${file}`]).join("")}`;
    }
    const key = args.join(" ");
    return responses[key] ?? "";
  };
}

const STATUS_OUTPUT = [
  " M src/foo.ts",
  "?? src/new.ts",
  " D src/gone.ts",
  " M tsconfig.json",
  " M pnpm-lock.yaml",
  "D  old.ts",
  "A  src/renamed.ts",
  "?? new file.ts",
  "",
].join("\0");

const RESPONSES: Record<string, string> = {
  "rev-parse --verify -q HEAD": "HEAD\n",
  [STATUS_ARGS.join(" ")]: STATUS_OUTPUT,

  "diff HEAD -- src/foo.ts": `diff --git a/src/foo.ts b/src/foo.ts
--- a/src/foo.ts
+++ b/src/foo.ts
@@ -1,2 +1,2 @@
-  const a=1;
+const a = 1;
-  const b=2;
+const b = 2;
`,
  "diff --numstat HEAD -- src/foo.ts": "1\t1\tsrc/foo.ts",

  "diff --no-index -- /dev/null src/new.ts": `diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,3 @@
+const x = 1;
+const y = 2;
+const z = 3;
`,

  "diff HEAD -- src/gone.ts": `diff --git a/src/gone.ts b/src/gone.ts
deleted file mode 100644
--- a/src/gone.ts
+++ /dev/null
@@ -1,5 +0,0 @@
-const a = 1;
-const b = 2;
-const c = 3;
-const d = 4;
-const e = 5;
`,
  "diff --numstat HEAD -- src/gone.ts": "0\t5\tsrc/gone.ts",

  "diff HEAD -- tsconfig.json": `diff --git a/tsconfig.json b/tsconfig.json
--- a/tsconfig.json
+++ b/tsconfig.json
@@ -1,2 +1,3 @@
 {
-  "target": "ES2022"
+  "target": "ES2022",
+  "strict": true
 }
`,
  "diff --numstat HEAD -- tsconfig.json": "1\t1\ttsconfig.json",

  "diff HEAD -- pnpm-lock.yaml": `diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml
--- a/pnpm-lock.yaml
+++ b/pnpm-lock.yaml
@@ -1,1 +1,1 @@
-lockfileVersion: '9.0'
+lockfileVersion: '9.1'
`,
  "diff --numstat HEAD -- pnpm-lock.yaml": "1\t1\tpnpm-lock.yaml",

  "diff HEAD -- src/renamed.ts": `diff --git a/src/renamed.ts b/src/renamed.ts
new file mode 100644
--- /dev/null
+++ b/src/renamed.ts
@@ -0,0 +1,2 @@
+const a = 1;
+const b = 2;
`,
  "diff --numstat HEAD -- src/renamed.ts": "2\t0\tsrc/renamed.ts",

  "diff --no-index -- /dev/null new file.ts": `diff --git a/new file.ts b/new file.ts
new file mode 100644
--- /dev/null
+++ b/new file.ts
@@ -0,0 +1,1 @@
+const w = 1;
`,
};

describe("parsePorcelain", () => {
  it("parses status entries", () => {
    const changes = parsePorcelain(STATUS_OUTPUT);
    expect(changes.get("src/foo.ts")).toEqual({
      indexStatus: " ",
      worktreeStatus: "M",
    });
    expect(changes.get("src/new.ts")).toEqual({
      indexStatus: "?",
      worktreeStatus: "?",
    });
    expect(changes.get("src/gone.ts")).toEqual({
      indexStatus: " ",
      worktreeStatus: "D",
    });
  });

  it("drops unsafe paths", () => {
    const changes = parsePorcelain("?? ../outside.ts\0?? /etc/passwd\0");
    expect(changes.size).toBe(0);
  });
});

describe("isSafeRelativePath", () => {
  it("rejects absolute and traversal paths", () => {
    expect(isSafeRelativePath("/etc/passwd")).toBe(false);
    expect(isSafeRelativePath("a/../b.ts")).toBe(false);
    expect(isSafeRelativePath("C:\\x.ts")).toBe(false);
    expect(isSafeRelativePath("src/a.ts")).toBe(true);
  });
});

describe("createGitCollector", () => {
  it("emits git_hunk facts with classifications", async () => {
    const collector = createGitCollector("/repo", {
      repoId: "repo-1",
      sessionId: "sess-1",
      execGit: fakeGit(RESPONSES),
      now: () => "2026-01-01T00:00:00.000Z",
    });
    const facts = (await collector.collect()) as GitHunkFact[];
    expect(facts).toHaveLength(7);

    const byFile = new Map(facts.map((fact) => [fact.file, fact]));
    expect(byFile.get("src/foo.ts")).toMatchObject({
      type: "git_hunk",
      added: 1,
      removed: 1,
      isFormattingOnly: true,
      isConfigOnly: false,
      isLockfile: false,
    });
    expect(byFile.get("src/new.ts")).toMatchObject({
      added: 3,
      removed: 0,
      isFormattingOnly: false,
    });
    expect(byFile.get("src/gone.ts")).toMatchObject({
      added: 0,
      removed: 5,
      isFormattingOnly: false,
    });
    expect(byFile.get("tsconfig.json")).toMatchObject({
      isConfigOnly: true,
      isFormattingOnly: false,
    });
    expect(byFile.get("pnpm-lock.yaml")).toMatchObject({
      isLockfile: true,
      isConfigOnly: false,
    });
    expect(byFile.get("src/renamed.ts")).toMatchObject({ added: 2, removed: 0 });
    expect(byFile.get("new file.ts")).toMatchObject({ added: 1, removed: 0 });
    // Without an injected prepareDiff no diff text is ever stored.
    for (const fact of facts) {
      expect(fact.diff).toMatchObject({ withheld: "not_captured", truncated: false, redactions: 0 });
      expect(fact.diff?.text).toBeUndefined();
      expect(fact.diff?.hash).toMatch(/^[0-9a-f]{16}$/);
    }

    expect(collector.facts).toHaveLength(7);
  });

  it("passes each file and its raw diff to an injected prepareDiff", async () => {
    const seen: [string, string][] = [];
    const collector = createGitCollector("/repo", {
      repoId: "repo-1",
      sessionId: "sess-1",
      execGit: fakeGit({ ...RESPONSES, [STATUS_ARGS.join(" ")]: " M src/foo.ts\0" }),
      prepareDiff: (file, rawDiff) => {
        seen.push([file, rawDiff]);
        return {
          hash: "0123456789abcdef",
          bytes: rawDiff.length,
          text: "prepared",
          truncated: false,
          redactions: 0,
        };
      },
    });
    const facts = (await collector.collect()) as GitHunkFact[];
    expect(seen).toEqual([["src/foo.ts", RESPONSES["diff HEAD -- src/foo.ts"]]]);
    expect(facts[0]?.diff).toMatchObject({ text: "prepared", hash: "0123456789abcdef" });
  });

  it("emits package.json hunks as config-only", async () => {
    const responses: Record<string, string> = {
      ...RESPONSES,
      [STATUS_ARGS.join(" ")]: " M package.json\0",
      "diff HEAD -- package.json": `diff --git a/package.json b/package.json
--- a/package.json
+++ b/package.json
@@ -1,2 +1,3 @@
 {
-  "name": "x"
+  "name": "x",
+  "version": "1.0.0"
 }
`,
      "diff --numstat HEAD -- package.json": "1\t1\tpackage.json",
    };
    const collector = createGitCollector("/repo", {
      repoId: "repo-1",
      sessionId: "sess-1",
      execGit: fakeGit(responses),
    });
    const facts = (await collector.collect()) as GitHunkFact[];
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({ file: "package.json", isConfigOnly: true });
  });
});

describe("createGitCollector in a repository", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function repository(files: Record<string, string>) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "jevcode-git-")));
    roots.push(root);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
      });
    const write = (file: string, text: string) => {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    };
    git("init", "-q", "-b", "main", "--template=");
    for (const [file, text] of Object.entries(files)) write(file, text);
    git("add", "-A");
    if (Object.keys(files).length > 0) git("commit", "-q", "-m", "start");
    const diffed: string[] = [];
    const run = defaultGitExec();
    const collector = createGitCollector(root, {
      execGit: (args, opts) => {
        if (args[0] === "diff") diffed.push(args.at(-1) ?? "");
        return run(args, opts);
      },
    });
    const collect = async () =>
      Object.fromEntries(((await collector.collect()) as GitHunkFact[]).map((fact) => [fact.file, `+${fact.added} -${fact.removed}`]));
    return { root, git, write, collector, collect, diffed };
  }

  it("reports new folders, names that git quotes, renames and work that was committed at once", async () => {
    const { root, git, write, collector, collect } = repository({ "a.ts": "1\n", "old.ts": "1\n2\n", "gone.ts": "1\n" });
    await collector.baseline();
    write("src/auth/login.ts", "1\n2\n");
    write("docs \u00e9 \"x\".md", "1\n");
    write("empty.ts", "");
    git("mv", "old.ts", "new.ts");
    expect(await collect()).toEqual({
      "src/auth/login.ts": "+2 -0",
      "docs \u00e9 \"x\".md": "+1 -0",
      "empty.ts": "+0 -0",
      "old.ts": "+0 -2",
      "new.ts": "+2 -0",
    });
    write("a.ts", "1\n2\n");
    write("docs \u00e9 \"x\".md", "1\n2\n");
    write("lib/quick.ts", "1\n");
    rmSync(join(root, "gone.ts"));
    git("add", "-A");
    git("commit", "-q", "-m", "agent");
    expect(await collect()).toEqual({
      "a.ts": "+1 -0",
      "docs \u00e9 \"x\".md": "+2 -0",
      "lib/quick.ts": "+1 -0",
      "gone.ts": "+0 -1",
    });
    expect(await collect()).toEqual({});
  });

  it("reads the diffs of all tracked files with one call, each as git shows it alone", async () => {
    const names = [...Array.from({ length: 30 }, (_, index) => `src/f${index}.ts`), "a[1].ts", "a1.ts", "tab\t\"é\".ts", "old.ts", "mode.sh", "link", "image.bin", "gone.ts"];
    const { root, git, write } = repository(Object.fromEntries(names.map((name) => [name, `one\ntwo\n${name}\n`])));
    const calls: string[][] = [];
    const raw = new Map<string, string>();
    const collector = createGitCollector(root, {
      execGit: (args, opts) => {
        calls.push(args);
        return defaultGitExec()(args, opts);
      },
      prepareDiff: (file, rawDiff) => {
        raw.set(file, rawDiff);
        return { hash: "0123456789abcdef", bytes: 0, truncated: false, redactions: 0, withheld: "not_captured" };
      },
    });
    await collector.baseline();
    for (const name of names) write(name, `one\n2\n${name}\ndiff --git a/x b/x\n`);
    git("mv", "old.ts", "new.ts");
    write("mode.sh", "one\ntwo\nmode.sh\n");
    chmodSync(join(root, "mode.sh"), 0o755);
    rmSync(join(root, "link"));
    symlinkSync("a1.ts", join(root, "link"));
    write("image.bin", "a\0b");
    rmSync(join(root, "gone.ts"));
    calls.length = 0;
    const facts = await collector.collect();
    expect(facts).toHaveLength(names.length + 1);
    expect(calls.filter((args) => args[0] === "diff")).toHaveLength(1);
    for (const [file, text] of raw) expect(text, file).toBe(git("diff", "HEAD", "--", `:(literal)${file}`));
  });

  it("still reports the other files when git cannot read one of them", async () => {
    const { root, write, collector, collect } = repository({ "a.ts": "1\n", "b.ts": "1\n", "c.ts": "1\n", "d.ts": "1\n" });
    await collector.baseline();
    for (const name of ["a.ts", "b.ts", "c.ts", "d.ts"]) write(name, "2\n");
    chmodSync(join(root, "b.ts"), 0);
    expect(await collect()).toEqual({ "a.ts": "+1 -1", "c.ts": "+1 -1", "d.ts": "+1 -1" });
    chmodSync(join(root, "b.ts"), 0o644);
    expect(await collect()).toEqual({ "b.ts": "+1 -1" });
  });

  it("reports files in a repository without a commit, before and after the first one", async () => {
    const { git, write, collector, collect } = repository({});
    await collector.baseline();
    write("a.ts", "1\n");
    git("add", "-A");
    expect(await collect()).toEqual({ "a.ts": "+1 -0" });
    write("b.ts", "1\n");
    git("add", "-A");
    git("commit", "-q", "-m", "first");
    expect(await collect()).toEqual({ "b.ts": "+1 -0" });
  });

  it("does not report what was changed or committed before the session, unless it changes again", async () => {
    const { git, write, collector, collect } = repository({ "a.ts": "1\n", "b.ts": "1\n", "c.ts": "1\n" });
    write("c.ts", "1\n2\n");
    git("commit", "-q", "-a", "-m", "the user's own commit");
    write("b.ts", "1\nuser\n");
    write("notes/user.md", "1\n");
    await collector.baseline();
    write("a.ts", "1\nagent\n");
    expect(await collect()).toEqual({ "a.ts": "+1 -0" });
    git("commit", "-q", "-a", "-m", "everything");
    expect(await collect()).toEqual({});
    write("b.ts", "1\nuser\nagent\n");
    expect(await collect()).toEqual({ "b.ts": "+2 -0" });
  });

  it("does not report commits that a pull or a branch switch brought in", async () => {
    const { git, write, collector, collect } = repository({ "a.ts": "1\n" });
    git("checkout", "-q", "-b", "other");
    write("theirs.ts", "1\n");
    git("add", "-A");
    execFileSync("git", ["-C", git("rev-parse", "--show-toplevel").trim(), "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "older"], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" },
    });
    git("checkout", "-q", "main");
    await collector.baseline();
    git("merge", "-q", "--ff-only", "other");
    write("a.ts", "1\n2\n");
    expect(await collect()).toEqual({ "a.ts": "+1 -0" });
  });

  it("runs no diff for a file whose content did not change, and reports one that left and came back", async () => {
    const { write, collector, collect, diffed } = repository({ "a.ts": "1\n" });
    await collector.baseline();
    write("a.ts", "2\n");
    write("new.ts", "1\n");
    expect(await collect()).toEqual({ "a.ts": "+1 -1", "new.ts": "+1 -0" });
    diffed.length = 0;
    write("a.ts", "2\n");
    expect(await collect()).toEqual({});
    expect(diffed).toEqual([]);
    write("a.ts", "1\n");
    expect(await collect()).toEqual({});
    write("a.ts", "2\n");
    expect(await collect()).toEqual({ "a.ts": "+1 -1" });
  });
});
