import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { runGit } from "./git-run.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Plain git, as a person's shell runs it. */
function plain(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "protocol.file.allow=always", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 20_000,
  });
}

interface Trap {
  repo: string;
  /** A program that only creates the marker file. */
  program: string;
  /** Another folder outside the repository. */
  spare: string;
}

function edit(repo: string, text = "b\n"): void {
  writeFileSync(path.join(repo, "a.txt"), text);
}

/** Each entry arms one setting that makes ordinary git run a program from the repository. */
const ROUTES: [string, (trap: Trap) => void, { from?: string; run?: string[][] }?][] = [
  ["a clean filter", ({ repo, program }) => {
    writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=x\n");
    plain(repo, "config", "filter.x.clean", program);
  }],
  ["a filter whose name holds an equals sign", ({ repo, program }) => {
    writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=x=y\n");
    plain(repo, "config", "filter.x=y.clean", program);
  }],
  ["a process filter that is required", ({ repo, program }) => {
    writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=x\n");
    plain(repo, "config", "filter.x.process", program);
    plain(repo, "config", "filter.x.required", "true");
  }],
  ["a filter in the worktree configuration", ({ repo, program }) => {
    writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=x\n");
    plain(repo, "config", "extensions.worktreeConfig", "true");
    plain(repo, "config", "--worktree", "filter.x.clean", program);
  }],
  ["a filter in an included file", ({ repo, program, spare }) => {
    writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=x\n");
    plain(repo, "config", "--file", path.join(spare, "more"), "filter.x.clean", program);
    plain(repo, "config", "include.path", path.join(spare, "more"));
  }],
  ["a filter in a submodule", ({ repo, program, spare }) => {
    plain(spare, "init", "-q");
    writeFileSync(path.join(spare, "s.txt"), "a\n");
    plain(spare, "add", "s.txt");
    plain(spare, "commit", "-qm", "sub");
    plain(repo, "submodule", "--quiet", "add", spare, "sub");
    plain(repo, "commit", "-qm", "submodule");
    writeFileSync(path.join(repo, "sub/.gitattributes"), "*.txt filter=x\n");
    plain(path.join(repo, "sub"), "config", "filter.x.clean", program);
    writeFileSync(path.join(repo, "sub/s.txt"), "b\n");
  }],
  ["fsmonitor", ({ repo, program }) => void plain(repo, "config", "core.fsmonitor", program)],
  ["an external diff", ({ repo, program }) => void plain(repo, "config", "diff.external", program)],
  ["a text conversion", ({ repo, program }) => {
    writeFileSync(path.join(repo, ".gitattributes"), "*.txt diff=x\n");
    plain(repo, "config", "diff.x.textconv", program);
  }],
  ["a hook", ({ repo, program }) => {
    mkdirSync(path.join(repo, ".git/hooks"), { recursive: true });
    writeFileSync(path.join(repo, ".git/hooks/post-index-change"), `#!/bin/sh\nexec ${program}\n`, { mode: 0o755 });
  }],
  ["the ssh command of a partial clone", ({ repo, program }) => {
    const blob = plain(repo, "rev-parse", "HEAD:a.txt").trim();
    rmSync(path.join(repo, ".git/objects", blob.slice(0, 2), blob.slice(2)));
    plain(repo, "config", "core.repositoryformatversion", "1");
    plain(repo, "config", "extensions.partialClone", "origin");
    plain(repo, "config", "remote.origin.url", "ssh://host.invalid/x");
    plain(repo, "config", "remote.origin.promisor", "true");
    plain(repo, "config", "core.sshCommand", program);
  }],
  ["a signature check", ({ repo, program }) => {
    const signed = plain(repo, "cat-file", "commit", "HEAD")
      .replace("\n\n", "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n");
    writeFileSync(path.join(repo, ".git/signed"), signed);
    plain(repo, "update-ref", "HEAD", plain(repo, "hash-object", "-t", "commit", "-w", ".git/signed").trim());
    plain(repo, "config", "log.showSignature", "true");
    plain(repo, "config", "gpg.program", program);
  }],
  ["a committed folder that is itself a bare repository", ({ repo, program }) => {
    const inner = path.join(repo, "sample");
    mkdirSync(path.join(inner, "objects"), { recursive: true });
    mkdirSync(path.join(inner, "refs"));
    writeFileSync(path.join(inner, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(inner, "config"), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = ..\n\tfsmonitor = ${program}\n`);
  }, { from: "sample", run: [["rev-parse", "--show-toplevel"], ["status", "--porcelain"]] }],
];

describe("runGit", { timeout: 30_000 }, () => {
  it.each(ROUTES)("does not run a program set by %s", async (_name, arm, { from = ".", run } = {}) => {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "jevcode-git-")));
    roots.push(dir);
    const repo = path.join(dir, "repo");
    const spare = path.join(dir, "spare");
    const program = path.join(dir, "program.sh");
    const marker = path.join(dir, "marker");
    mkdirSync(repo);
    mkdirSync(spare);
    writeFileSync(program, `#!/bin/sh\n: > "${marker}"\n`, { mode: 0o755 });
    plain(repo, "init", "-q");
    edit(repo, "a\n");
    plain(repo, "add", "a.txt");
    plain(repo, "commit", "-qm", "first");
    arm({ repo, program, spare });
    edit(repo);

    if (!run) expect(await runGit(repo, ["status", "--porcelain"])).toContain(" M a.txt\n");
    const cwd = path.join(repo, from);
    const commands = run ?? [["status", "--porcelain"], ["diff", "HEAD"], ["show", "HEAD:a.txt"], ["log", "-1"]];
    for (const args of commands) await runGit(cwd, args).catch(() => "");
    expect(existsSync(marker)).toBe(false);

    // The trap is armed: ordinary git does run the program.
    for (const args of commands) {
      try {
        plain(cwd, ...args);
      } catch {
        // Some of these programs make git fail.
      }
    }
    expect(existsSync(marker)).toBe(true);
  });

  it("still reports an edit under a filter of the repository, and ignores an inherited GIT_DIR", async () => {
    const repo = realpathSync(mkdtempSync(path.join(os.tmpdir(), "jevcode-git-")));
    roots.push(repo);
    plain(repo, "init", "-q");
    edit(repo, "a\n");
    writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=x\n");
    plain(repo, "add", ".");
    plain(repo, "commit", "-qm", "first");
    plain(repo, "config", "filter.x.clean", "cat");
    edit(repo);
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(repo, "missing");
    try {
      expect(await runGit(repo, ["status", "--porcelain"])).toBe(" M a.txt\n");
      expect(await runGit(repo, ["diff", "HEAD"])).toContain("-a\n+b\n");
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });
});
