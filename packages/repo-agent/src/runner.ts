import { execFile, spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";
import { isSecretName } from "@jevcode/codebase-map";
import { listRepoFiles } from "@jevcode/codebase-map/node";
import { isSecretPath } from "@jevcode/evidence-engine/redactor";
import { CANCELLED, TIMED_OUT, type Writer, type WriterUsage } from "./brief.js";
import type { AutoConfig } from "./config.js";
import { NESTED_ENV } from "./io.js";
import { BRIEF_JSON_SCHEMA } from "./report.js";

export interface RunnerOptions {
  repo: string;
  prompt: string;
  model?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface ProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  input: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onStdout?: (chunk: Buffer) => void;
  exitMessage: (code: number | null) => string;
  missingMessage: string;
}

/** Strip inherited Git redirection and nested execution markers. Preserve provider authentication. */
function childEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_") && !["CODEX_THREAD_ID", "CODEX_INTERNAL_ORIGINATOR_OVERRIDE"].includes(key)));
  return { ...env, [NESTED_ENV]: "1", ...extra };
}

/**
 * Starts the provider in the place of this shell, beside a watcher in the same process group. Only this process holds
 * the other end of the watcher's pipe, so the group is killed when this process ends in any way: a brief that nobody
 * can store any more is not written. A line on the pipe sends the watcher away.
 */
const WATCHED = `{ trap '' TERM; read -r _ || kill -KILL 0; } <&3 >/dev/null 2>&1 & exec "$@" 3<&-`;

/** Runs one provider process in its own group; cancellation, timeout and the end of this process terminate every descendant. */
function runProcess(options: ProcessOptions): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const posix = process.platform !== "win32";
    const [command, args] = posix ? ["/bin/sh", ["-c", WATCHED, "sh", options.command, ...options.args]] : [options.command, options.args];
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", options.onStdout ? "pipe" : "ignore", "pipe", "pipe"], detached: posix });
    const watcher = child.stdio?.[3] as Writable | undefined;
    let reason: string | null = null;
    let killed: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    let exitCode: number | null = null;
    let escalated = false;
    const finish = () => {
      if (!closed || (killed && !escalated)) return;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      if (reason) reject(new Error(reason));
      // How the shell reports a command that it cannot find.
      else if (posix && exitCode === 127) reject(new Error(options.missingMessage));
      else if (exitCode !== 0) reject(new Error(options.exitMessage(exitCode)));
      else resolve();
    };
    const stop = (message: string) => {
      if (reason) return;
      reason = message;
      const kill = (signal: NodeJS.Signals) => {
        try { if (child.pid && posix) process.kill(-child.pid, signal); else child.kill(signal); } catch { /* already exited */ }
      };
      kill("SIGTERM");
      // A leader can close its pipes while a descendant ignores TERM. Always finish
      // group escalation before reporting cancellation, even after leader exit.
      killed = setTimeout(() => { kill("SIGKILL"); escalated = true; finish(); }, 2_000);
    };
    const timer = setTimeout(() => stop(TIMED_OUT), options.timeoutMs);
    const abort = () => stop(CANCELLED);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.onStdout) child.stdout?.on("data", options.onStdout);
    // Drain diagnostics without replaying private agent logs into the human-facing output.
    child.stderr?.on("data", () => {});
    child.stdin?.on("error", () => {});
    child.on("error", () => { reason = options.missingMessage; });
    watcher?.on("error", () => {});
    child.on("exit", () => watcher?.end("\n"));
    child.on("close", (code) => {
      closed = true;
      exitCode = code;
      finish();
    });
    child.stdin?.end(options.input);
    if (options.signal?.aborted) abort();
  });
}

/** Uses installed/authenticated Codex with integrations, hooks and delegation disabled. */
export async function runCodex(options: RunnerOptions): Promise<unknown> {
  const temporary = await mkdtemp(path.join(tmpdir(), "jevcode-brief-"));
  try {
    const schema = path.join(temporary, "schema.json");
    const output = path.join(temporary, "report.json");
    await writeFile(schema, JSON.stringify(BRIEF_JSON_SCHEMA), { mode: 0o600 });
    const args = ["exec", "--ignore-user-config", "--ephemeral", "--sandbox", "read-only", "--color", "never", "--json", "--cd", options.repo, "--output-schema", schema, "--output-last-message", output,
      "-c", "approval_policy=\"never\"", "-c", "web_search=\"disabled\"", "-c", "mcp_servers={}",
      "-c", "features.shell_snapshot=false", "-c", "shell_environment_policy.inherit=\"core\"",
      "--disable", "apps", "--disable", "hooks", "--disable", "multi_agent", "--disable", "in_app_browser",
      "--disable", "in_app_local_automation", "--disable", "skill_mcp_dependency_install"];
    if (options.model) args.push("--model", options.model);
    args.push("-");
    await runProcess({
      command: "codex", args, cwd: options.repo, env: childEnvironment(), input: options.prompt, timeoutMs: options.timeoutMs ?? 300_000, signal: options.signal,
      exitMessage: (code) => `Codex exited with code ${String(code)}. Check codex login status and CLI compatibility; no checkpoint was saved.`,
      missingMessage: "Could not start Codex. Install the Codex CLI and run codex login, or export the prompt for another agent.",
    });
    const raw = await readFile(output, "utf8");
    if (raw.length > 100_000) throw new Error("Codex returned an oversized brief.");
    try { return JSON.parse(raw) as unknown; } catch { throw new Error("Codex did not return a complete structured brief; no checkpoint was saved."); }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

const OPENCODE_AGENT = "jevcode-brief";
type ReadRules = Record<string, "allow" | "deny">;
// The names that evidence collection excludes as secret (isSecretPath and isSecretName). OpenCode matches
// wildcards against the path ("*" crosses "/") and the last matching rule wins, so the denials follow the
// allow. It matches case, so each name is listed in capitals too.
const SECRET_NAMES = [".env*", "*.pem", "*.key", "*.p8", "*.p12", "*.pfx", "*.jks", "*.keystore", "*.asc", "*.gpg", "*.tfvars",
  "id_rsa*", "id_ed25519*", "id_ecdsa*", "id_dsa*", ".npmrc", ".netrc", ".pgpass", ".pypirc", ".htpasswd", ".git-credentials",
  "credentials", "credentials.json", "service-account*.json"];
export const READ_RULES: ReadRules = Object.fromEntries([
  ["*", "allow"],
  ...SECRET_NAMES.flatMap((name) => [name, name.toUpperCase()]).flatMap((name) => [[name, "deny"], [name.startsWith("*") ? name : `*/${name}`, "deny"]]),
]);

/** Files checked at the same time: a large checkout has 100,000 of them. */
const LINK_CHECKS = 64;

/**
 * OpenCode checks the path a model asks for, not where it leads. Deny each link in the checkout
 * that leaves it or ends at a secret file, as evidence collection does.
 */
async function linkRules(repo: string, signal: AbortSignal): Promise<ReadRules> {
  const root = await realpath(repo);
  const denied = async (file: string): Promise<boolean> => {
    const absolute = path.join(root, file);
    if (!(await lstat(absolute).then((info) => info.isSymbolicLink(), () => false))) return false;
    const target = path.relative(root, await realpath(absolute).catch(() => path.dirname(root)));
    return target === ".." || target.startsWith(`..${path.sep}`) || isSecretPath(target) || isSecretName(target);
  };
  const rules: ReadRules = {};
  const files = await listRepoFiles(root, signal);
  for (let from = 0; from < files.length; from += LINK_CHECKS) {
    signal.throwIfAborted();
    const batch = files.slice(from, from + LINK_CHECKS);
    const results = await Promise.all(batch.map(denied));
    for (const file of batch.filter((_, index) => results[index])) {
      // JavaScript moves an all-digit key in front of the "*" rule, where it has no effect.
      const name = /^\d+$/.test(file) ? `${file.slice(0, -1)}?` : file;
      for (const pattern of [name, `*/${name}`, `${name}/*`, `*/${name}/*`]) rules[pattern] = "deny";
    }
  }
  return rules;
}
// Deny everything (including MCP tools), then allow path-checked reads and name-only glob. grep is denied:
// it is permission-checked against the search pattern, not the file, and searches hidden files.
const READ_ONLY = { "*": "deny", read: READ_RULES as ReadRules, glob: "allow", external_directory: "deny", doom_loop: "deny" };
/**
 * The only configuration the writer sees. Denied tools are not offered to the model at all. The title
 * agent would send the whole prompt a second time, outside the usage that OpenCode reports.
 */
export const OPENCODE_CONFIG = {
  $schema: "https://opencode.ai/config.json",
  autoupdate: false, share: "disabled", snapshot: false, mcp: {},
  default_agent: OPENCODE_AGENT,
  permission: READ_ONLY,
  agent: {
    [OPENCODE_AGENT]: { description: "Read-only repository briefing agent", mode: "primary", steps: 50, permission: READ_ONLY },
    build: { disable: true }, plan: { disable: true }, general: { disable: true }, explore: { disable: true }, title: { disable: true },
  },
};

/**
 * OPENCODE_CONFIG_CONTENT alone merges over the user's global and project config, so global MCP
 * servers, plugins and instructions would still load. A private XDG config home and session
 * database, plus the disable flags, leave only the supplied config. Provider credentials live
 * under XDG_DATA_HOME, which is kept. `links` are the checkout's own denials from linkRules.
 */
export function openCodeEnvironment(directory: string, links: ReadRules = {}): Record<string, string> {
  const permission = { ...READ_ONLY, read: { ...READ_RULES, ...links } };
  const config = { ...OPENCODE_CONFIG, permission, agent: { ...OPENCODE_CONFIG.agent, [OPENCODE_AGENT]: { ...OPENCODE_CONFIG.agent[OPENCODE_AGENT], permission } } };
  return {
    XDG_CONFIG_HOME: path.join(directory, "config"), OPENCODE_DB: path.join(directory, "sessions.db"),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_PURE: "1",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
  };
}

interface OpenCodeTokens { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } }
interface OpenCodeEvent { type?: string; part?: { type?: string; text?: string; tokens?: OpenCodeTokens }; error?: unknown }

/** The last text part is the answer (earlier ones can be preamble); step-finish parts carry token counts. */
export function parseOpenCodeEvents(stdout: string): { text: string; usage: WriterUsage | null; error: string | null } {
  let text = "";
  const totals = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  let measured = false;
  let validUsage = true;
  let error: string | null = null;
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let event: OpenCodeEvent;
    try { event = JSON.parse(line) as OpenCodeEvent; } catch { continue; }
    if (event.type === "text" && typeof event.part?.text === "string") text = event.part.text;
    if (event.type === "step_finish" && event.part?.tokens) {
      const tokens = event.part.tokens;
      const values = [tokens.input, tokens.output, tokens.reasoning, tokens.cache?.read, tokens.cache?.write];
      if (values.some((value) => value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0))) validUsage = false;
      totals.input += tokens.input ?? 0;
      totals.output += tokens.output ?? 0;
      totals.reasoning += tokens.reasoning ?? 0;
      totals.cacheRead += tokens.cache?.read ?? 0;
      totals.cacheWrite += tokens.cache?.write ?? 0;
      measured = true;
    }
    // Provider messages can echo submitted content; keep only the error class.
    if (event.type === "error") {
      const record = typeof event.error === "object" && event.error !== null ? (event.error as { name?: unknown; type?: unknown }) : null;
      const raw = typeof record?.name === "string" ? record.name : typeof record?.type === "string" ? record.type : null;
      const safe = raw && /^[A-Za-z0-9_.-]{1,64}$/.test(raw) ? raw : null;
      error = `OpenCode reported ${safe ?? "a provider error"}`;
    }
  }
  return { text, usage: measured && validUsage && Object.values(totals).every((value) => Number.isFinite(value) && value >= 0) ? totals : null, error };
}

/** An answer that is not one parseable JSON object; the writer gets one chance to correct it. */
export class WriterFormatError extends Error {
  constructor(message: string, readonly answer: string) { super(message); this.name = "WriterFormatError"; }
}

/** Models without a structured-output option may wrap JSON in prose or a fence. */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(text)?.[1];
  const candidate = fenced ?? text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  if (!candidate.trim()) throw new WriterFormatError("The writer did not return a structured brief; no checkpoint was saved.", text.slice(0, 20_000));
  try { return JSON.parse(candidate) as unknown; }
  catch { throw new WriterFormatError("The writer did not return a complete structured brief; no checkpoint was saved.", text.slice(0, 20_000)); }
}

export interface OpenCodeOptions extends RunnerOptions { model: string; variant?: string }

const VERSION_TIMEOUT_MS = 5_000;
const VERSION_CACHE_MS = 10_000;
const versionCache = new Map<string, { at: number; major: 1 | 2 }>();

export function parseOpenCodeMajor(output: string): 1 | 2 | null {
  const match = /(?:^|[^\w.])v?((\d{1,4})\.\d{1,5}\.\d{1,5}(?:[-+][0-9A-Za-z.-]{0,40})?)(?![\w.])/.exec(output.slice(0, 4_096));
  if (!match) return null;
  const major = Number(match[2]);
  if (major >= 2) return 2;
  if (major === 1) return 1;
  return null;
}

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Prefer PATH (including test shims), then fall back to ~/.opencode/bin/opencode for non-login hooks. */
export function resolveOpenCodeCommand(env: NodeJS.ProcessEnv = process.env): string {
  const names = process.platform === "win32" ? ["opencode.exe", "opencode.cmd", "opencode"] : ["opencode"];
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  const home = env.HOME || homedir();
  for (const name of names) {
    const candidate = path.join(home, ".opencode", "bin", name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return "opencode";
}

function executableSignature(command: string): string | null {
  if (!path.isAbsolute(command)) return null;
  try {
    const info = statSync(command);
    return `${String(info.ino)}:${String(info.size)}:${String(info.mtimeMs)}`;
  } catch {
    return null;
  }
}

async function detectOpenCodeMajor(command: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<1 | 2> {
  const signature = executableSignature(command);
  const cacheKey = signature ? `${command}\0${signature}` : null;
  const now = Date.now();
  if (cacheKey) {
    const cached = versionCache.get(cacheKey);
    if (cached && now - cached.at <= VERSION_CACHE_MS) return cached.major;
  }
  const major = await new Promise<1 | 2>((resolve) => {
    try {
      execFile(command, ["--version"], { env, timeout: VERSION_TIMEOUT_MS, maxBuffer: 4_096, encoding: "utf8", windowsHide: true, signal }, (error, stdout, stderr) => {
        if (error) { resolve(1); return; }
        resolve(parseOpenCodeMajor(String(stdout || stderr)) ?? 1);
      });
    } catch {
      resolve(1);
    }
  });
  if (cacheKey && !signal?.aborted) versionCache.set(cacheKey, { at: now, major });
  return major;
}

export function openCodeRunArgs(options: { repo: string; model: string; variant?: string; major: 1 | 2 }): string[] {
  const instruction = "Carry out the assignment below for this repository. Return only the final JSON report.";
  if (options.major === 2) {
    const model = options.variant && !options.model.includes("#") ? `${options.model}#${options.variant}` : options.model;
    return ["run", "--standalone", "--format", "json", "--model", model, "--agent", OPENCODE_AGENT, "--", instruction];
  }
  const args = ["run", "--pure", "--format", "json", "--model", options.model, "--agent", OPENCODE_AGENT, "--dir", options.repo];
  if (options.variant) args.push("--variant", options.variant);
  args.push("--", instruction);
  return args;
}

/** Muse Spark and DeepSeek run through OpenCode with only the supplied read-only agent config. */
export async function runOpenCode(options: OpenCodeOptions): Promise<{ value: unknown; usage: WriterUsage | null }> {
  const timeoutMs = options.timeoutMs ?? 600_000;
  const deadline = Date.now() + timeoutMs;
  const expired = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, expired]) : expired;
  const temporary = await mkdtemp(path.join(tmpdir(), "jevcode-opencode-"));
  try {
    const links = await linkRules(options.repo, signal).catch((error: unknown) => {
      throw signal.aborted ? new Error(options.signal?.aborted ? CANCELLED : TIMED_OUT) : error;
    });
    const env = childEnvironment(openCodeEnvironment(temporary, links));
    const command = resolveOpenCodeCommand(env);
    const major = await detectOpenCodeMajor(command, env, signal);
    // run appends piped stdin to the message, so the full assignment never touches argv or disk.
    const args = openCodeRunArgs({ repo: options.repo, model: options.model, variant: options.variant, major });
    const chunks: Buffer[] = [];
    let bytes = 0;
    const events = () => parseOpenCodeEvents(Buffer.concat(chunks).toString("utf8"));
    // A stopped, failed or unusable run still used the tokens of the steps it finished.
    const spent = (error: unknown): never => { throw Object.assign(error as Error, { usage: events().usage }); };
    await runProcess({
      command, args, cwd: options.repo, input: options.prompt, timeoutMs: deadline - Date.now(), signal: options.signal,
      env,
      onStdout: (chunk) => { bytes += chunk.length; if (bytes <= 32 * 1024 * 1024) chunks.push(chunk); },
      exitMessage: (code) => `OpenCode exited with code ${String(code)} for ${options.model}. Check opencode auth and the model name; no checkpoint was saved.`,
      missingMessage: "Could not start OpenCode. Install the OpenCode CLI and authenticate the provider, or use --runner codex.",
    }).catch(spent);
    const { text, usage, error } = events();
    try {
      if (!text) throw new Error(`${error ?? "OpenCode returned no answer"} for ${options.model}; no checkpoint was saved.`);
      if (text.length > 100_000) throw new Error("The writer returned an oversized brief.");
      return { value: extractJson(text), usage };
    } catch (failure) { return spent(failure); }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export type RunnerName = "muse" | "deepseek" | "codex";

export function openCodeWriter(id: string, model: string, variant?: string): Writer {
  return { id, model, run: (prompt, options) => runOpenCode({ prompt, model, variant, ...options }) };
}

export function codexWriter(model?: string): Writer {
  return { id: "codex", model: model ?? null, run: async (prompt, options) => ({ value: await runCodex({ prompt, model, ...options }), usage: null }) };
}

/** muse: the configured writer, then the configured fallback. deepseek and codex run alone. */
export function writersFor(runner: RunnerName, config: AutoConfig, model?: string, variant?: string): Writer[] {
  if (runner === "codex") return [codexWriter(model)];
  if (runner === "deepseek") return [openCodeWriter("deepseek", model ?? config.fallback?.model ?? "deepseek/deepseek-flash", variant ?? config.fallback?.variant ?? "high")];
  const primary = openCodeWriter("muse", model ?? config.writer.model, variant ?? config.writer.variant);
  return config.fallback ? [primary, openCodeWriter("deepseek", config.fallback.model, variant ?? config.fallback.variant)] : [primary];
}
