import { createHash } from "node:crypto";
import { lstat, open, readFile, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { isSkippedPath, normalizePath } from "@jevcode/codebase-map";
import { runGit } from "@jevcode/evidence-engine/git-run";
import { isSecretPath, redactText } from "@jevcode/evidence-engine/redactor";

/** Set in every writer process so a hook fired inside a briefing run cannot start another one. */
export const NESTED_ENV = "JEVCODE_BRIEFING";
export const hash = (text: string | Buffer): string => createHash("sha1").update(text).digest("hex");
/** Hides secrets. Name the file that a text is from: its kind decides what can be code. */
// eslint-disable-next-line no-control-regex -- Strip terminal control and bidi characters from untrusted evidence.
export const clean = (text: string, file?: string): string => redactText(text, file).text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "");
/**
 * Cleans a whole text and returns its lines under their own numbers. A line that is cut out first says nothing about
 * the secret key above it, and a private key would become one line.
 */
export const cleanLines = (text: string, file?: string): string[] => clean(text.replace(
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  (block) => `[REDACTED:private_key]${block.replace(/[^\n]/g, "")}`,
), file).split("\n");
/** Redact values before JSON encoding so a replacement cannot consume JSON delimiters. */
export function cleanData(value: unknown): unknown {
  if (typeof value === "string") return clean(value);
  if (Array.isArray(value)) return value.map(cleanData);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cleanData(item)]));
  return value;
}
export const eligible = (file: string): boolean => normalizePath(file) === file && !isSkippedPath(file) && !isSecretPath(file);

/** Read-only Git. No setting inside the repository can start a program (see `runGit`). */
export async function git(root: string, args: string[]): Promise<string> {
  try {
    return await runGit(root, args, { maxBuffer: 32 * 1024 * 1024, timeout: 30_000 });
  } catch {
    throw new Error(`Git could not complete ${args[0] ?? "the request"}. Check the repository and revision.`);
  }
}

/** Readers see the old content or the new content, never a part of it. */
export async function replaceFile(target: string, content: string): Promise<void> {
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    const file = await open(temporary, "w", 0o600);
    try { await file.writeFile(content); } finally { await file.close(); }
    await rename(temporary, target);
  } finally { await rm(temporary, { force: true }); }
}

/** Reject symlinks, including symlinked parents, escapes, binaries and secret paths. */
export async function readSource(root: string, file: string): Promise<string | null> {
  if (!eligible(file)) return null;
  try {
    const absolute = path.join(root, file);
    const actual = await realpath(absolute);
    if (actual !== absolute || !actual.startsWith(root + path.sep)) return null;
    const info = await lstat(actual);
    if (!info.isFile() || info.size > 1024 * 1024) return null;
    const bytes = await readFile(actual);
    if (bytes.length > 1024 * 1024 || bytes.includes(0)) return null;
    return bytes.toString("utf8");
  } catch {
    return null;
  }
}
