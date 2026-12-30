import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { acquireLease } from "./lease.js";

export interface Lock {
  /** False once another process has the lock. */
  held(): Promise<boolean>;
  /** Aborts when the lock is lost while it is in use: the work under it has to stop. */
  lost: AbortSignal;
  release(): Promise<void>;
}

/** From <sys/fcntl.h>; Node has no name for it. */
const O_EXLOCK = 0x20;

/**
 * Takes the lock on a file, or returns null while another process has it.
 *
 * macOS locks a file as it opens it, and frees it when the file is closed or its process ends. A suspended owner
 * keeps its lock and a dead one leaves nothing to clean up. The content of the file means nothing, and the file is
 * never removed, because a new file under the same name would be a second lock. Linux has no such flag, so there a
 * lease of `leaseMs` stands in for it, which its owner renews.
 */
export async function acquireLock(file: string, leaseMs: number): Promise<Lock | null> {
  if (process.platform !== "darwin") return acquireLease(file, leaseMs);
  const handle = await open(file, constants.O_CREAT | constants.O_RDWR | constants.O_NONBLOCK | O_EXLOCK, 0o600)
    .catch((error: NodeJS.ErrnoException) => { if (error.code === "EAGAIN") return null; throw error; });
  if (handle === null) return null;
  const { ino } = await handle.stat();
  return {
    // Only an older version of jevcode, or a person, puts another file in its place.
    held: async () => (await stat(file).catch(() => null))?.ino === ino,
    lost: new AbortController().signal,
    release: () => handle.close(),
  };
}

const LEASE_MS = 10_000;
const WAIT_MS = 60_000;

/** Does short work alone, after any other process that is doing its own. */
export async function withLock<T>(file: string, work: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const lock = await acquireLock(file, LEASE_MS);
    if (lock) {
      try { return await work(); }
      finally { await lock.release(); }
    }
    if (Date.now() >= deadline) throw new Error(`Another jevcode command has kept ${file} locked for ${WAIT_MS / 1000} seconds. Run this again when that command has finished.`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
