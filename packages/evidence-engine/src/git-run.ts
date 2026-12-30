import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface GitRunOptions {
  maxBuffer?: number;
  timeout?: number;
  signal?: AbortSignal;
  /** Text for the command's standard input. */
  input?: string;
}

/**
 * Settings that would let the repository being read start a program. They go in
 * the environment, because `-c name=value` misreads a filter name that holds `=`.
 */
const SAFE_CONFIG: readonly (readonly [string, string])[] = [
  ["core.fsmonitor", "false"],
  ["core.hooksPath", "/dev/null"],
  ["core.pager", "cat"],
  ["log.showSignature", "false"],
  // A committed folder laid out like a bare repository is data, not a repository.
  ["safe.bareRepository", "explicit"],
];

function gitEnvironment(config: readonly (readonly [string, string])[]): NodeJS.ProcessEnv {
  // An inherited GIT_DIR, GIT_INDEX_FILE and the like would redirect the command.
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  // A missing object in a partial clone would be fetched with the repository's own ssh command.
  env.GIT_NO_LAZY_FETCH = "1";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_CONFIG_COUNT = String(config.length);
  config.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

/** Content filters that the repository defines. The user's own, such as Git LFS, stay on. */
async function repositoryFilters(cwd: string, options: Omit<GitRunOptions, "input">): Promise<[string, string][]> {
  const listed = await exec(
    "git",
    ["-C", cwd, "config", "--show-scope", "--includes", "--name-only", "-z", "--get-regexp", String.raw`^filter\..*\.(clean|process)$`],
    { ...options, encoding: "utf8", env: gitEnvironment(SAFE_CONFIG) },
  ).then(
    ({ stdout }) => stdout,
    (error: unknown) => {
      // Exit code 1 means that no filter is defined.
      if ((error as { code?: unknown }).code === 1) return "";
      throw error;
    },
  );
  const fields = listed.split("\0");
  const names = new Set<string>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const scope = fields[i];
    if (scope === "system" || scope === "global") continue;
    names.add((fields[i + 1] ?? "").replace(/\.(?:clean|process)$/, ""));
  }
  return [...names].flatMap((name): [string, string][] => [
    [`${name}.clean`, ""],
    [`${name}.process`, ""],
    [`${name}.required`, "false"],
  ]);
}

/**
 * Runs a git command that only reads, and returns its output. Nothing inside the
 * repository can start a program: hooks, fsmonitor, pagers, external diff and
 * text conversion, content filters, signature checks and lazy fetches are off.
 * `args` starts with the git subcommand. Rejects with the error of `execFile`.
 *
 * Git enters a submodule with the submodule's own settings to look for uncommitted
 * edits, so those edits are not reported. A moved submodule commit still is.
 */
export async function runGit(cwd: string, args: readonly string[], { input, ...options }: GitRunOptions = {}): Promise<string> {
  const [command = "", ...rest] = args;
  const readsFiles = command === "status" || command === "diff";
  const guards = [
    ...(readsFiles ? ["--ignore-submodules=dirty"] : []),
    ...(command === "diff" || command === "show" || command === "log" ? ["--no-ext-diff", "--no-textconv"] : []),
  ];
  const config = readsFiles ? [...SAFE_CONFIG, ...(await repositoryFilters(cwd, options))] : SAFE_CONFIG;
  const running = exec("git", ["-C", cwd, command, ...guards, ...rest], {
    ...options,
    encoding: "utf8",
    env: gitEnvironment(config),
  });
  if (input !== undefined) {
    // A command that stops early closes its input. The promise reports why it stopped.
    running.child.stdin?.on("error", () => {});
    running.child.stdin?.end(input);
  }
  return (await running).stdout;
}
