import { randomUUID } from "node:crypto";
import { link, readFile, rename, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import { hash } from "./io.js";

const OwnerSchema = z.object({ pid: z.number(), token: z.string(), expiresAt: z.number() });
type Owner = z.infer<typeof OwnerSchema>;

/** Replacing a stale lock takes milliseconds. */
const RECLAIM_MS = 10_000;

export interface Lock {
  /** False once the lock expired or another process has taken it over. */
  held(): Promise<boolean>;
  /** Aborts when the lock could not be renewed: the work under it has to stop. */
  lost: AbortSignal;
  release(): Promise<void>;
}

const readText = (file: string): Promise<string | null> => readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
const ownerOf = (text: string | null): Owner | null => { try { return OwnerSchema.parse(JSON.parse(text ?? "")); } catch { return null; } };
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } };

/**
 * Takes the lock file, or returns null while another owner has it. The file is linked into place fully
 * written and names its owner and the owner's own expiry, which the owner renews until it releases the lock. It
 * is stale when that process is gone, it expired (PIDs are reused after a crash or reboot), or it is unreadable.
 *
 * A stale lock is replaced under a second lock named after the exact content found, so one of the processes
 * that judged it stale replaces it. A process that comes late finds other content and starts over, instead of
 * removing the new owner's lock.
 */
export async function acquireLock(file: string, ttlMs: number): Promise<Lock | null> {
  const token = randomUUID();
  let expiresAt = 0;
  const put = async (place: (from: string, to: string) => Promise<void>): Promise<void> => {
    const temporary = `${file}.${token}.tmp`;
    const owner: Owner = { pid: process.pid, token, expiresAt: Date.now() + ttlMs };
    try {
      await writeFile(temporary, JSON.stringify(owner), { mode: 0o600 });
      await place(temporary, file);
      expiresAt = owner.expiresAt;
    } finally { await rm(temporary, { force: true }); }
  };
  const lost = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let renewal = Promise.resolve();
  const lock: Lock = {
    held: async () => Date.now() < expiresAt && ownerOf(await readText(file))?.token === token,
    lost: lost.signal,
    async release() {
      clearInterval(timer);
      await renewal;
      // Another process may be replacing an expired lock, so it stays for the next one to reclaim.
      if (await lock.held()) await rm(file, { force: true });
    },
  };
  const owned = (): Lock => {
    let renewing = false;
    timer = setInterval(() => {
      if (renewing) return;
      renewing = true;
      renewal = lock.held().then((held) => held ? put(rename) : Promise.reject(new Error("The lock was lost.")))
        .catch(() => { clearInterval(timer); lost.abort(); })
        .finally(() => { renewing = false; });
    }, ttlMs / 5).unref();
    return lock;
  };
  for (;;) {
    try { await put(link); return owned(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const found = await readText(file);
    if (found === null) continue;
    const owner = ownerOf(found);
    if (owner && alive(owner.pid) && Date.now() < owner.expiresAt) return null;
    const claim = await acquireLock(`${file}.${hash(found)}`, RECLAIM_MS);
    if (claim === null) return null;
    try {
      if (await readText(file) === found) { await put(rename); return owned(); }
    } finally { await claim.release(); }
  }
}

/** Does short work alone. Waits for another owner, whose exit or expiry ends the wait. */
export async function withLock<T>(file: string, work: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 2 * RECLAIM_MS;
  for (;;) {
    const lock = await acquireLock(file, RECLAIM_MS);
    if (lock) {
      try { return await work(); }
      finally { await lock.release(); }
    }
    if (Date.now() >= deadline) throw new Error(`${file} stayed locked. Delete that file if no jevcode command is running.`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
