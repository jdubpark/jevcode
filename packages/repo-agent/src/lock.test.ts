import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock, withLock, type Lock } from "./lock.js";

let directory: string;
let file: string;
beforeEach(async () => { directory = await mkdtemp(path.join(tmpdir(), "jevcode-lock-")); file = path.join(directory, "x.lock"); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

/** What a process leaves behind when it dies, when its lock expires, and when a lock is unreadable. */
const STALE = [
  JSON.stringify({ pid: 2 ** 30, token: "gone", expiresAt: Date.now() + 60_000 }),
  JSON.stringify({ pid: process.pid, token: "expired", expiresAt: 1 }),
  "12345",
];

describe("lock file", () => {
  it("lets one of many processes replace a stale lock", async () => {
    for (let round = 0; round < 60; round += 1) {
      await writeFile(file, STALE[round % STALE.length]!);
      const locks = (await Promise.all(Array.from({ length: 8 }, () => acquireLock(file, 60_000)))).filter((lock): lock is Lock => lock !== null);
      expect(locks).toHaveLength(1);
      expect(await locks[0]!.held()).toBe(true);
      await locks[0]!.release();
      expect(await readdir(directory)).toEqual([]);
    }
  });

  it("keeps the lock for work that takes longer than its expiry", async () => {
    const lock = (await acquireLock(file, 1500))!;
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(await acquireLock(file, 60_000)).toBeNull();
    expect(await lock.held()).toBe(true);
    expect(lock.lost.aborted).toBe(false);
    await lock.release();
    expect(await readdir(directory)).toEqual([]);
  });

  it("tells an owner that could not renew its lock to stop, and leaves the new owner's lock alone", async () => {
    const first = (await acquireLock(file, 50))!;
    // A suspended process renews nothing.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
    expect(await first.held()).toBe(false);
    const second = (await acquireLock(file, 60_000))!;
    await new Promise((resolve) => { if (first.lost.aborted) resolve(null); else first.lost.addEventListener("abort", resolve, { once: true }); });
    expect(await acquireLock(file, 60_000)).toBeNull();
    await first.release();
    expect(await second.held()).toBe(true);
    await second.release();
  });

  it("loses no update when many writers change one file", async () => {
    const counter = path.join(directory, "counter");
    await writeFile(counter, "0");
    await Promise.all(Array.from({ length: 12 }, () => withLock(file, async () => {
      await writeFile(counter, String(Number(await readFile(counter, "utf8")) + 1));
    })));
    expect(await readFile(counter, "utf8")).toBe("12");
  });
});
