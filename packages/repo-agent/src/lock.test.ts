import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock, withLock } from "./lock.js";

let directory: string;
let file: string;
const children: ChildProcess[] = [];
beforeEach(async () => { directory = await mkdtemp(path.join(tmpdir(), "jevcode-lock-")); file = path.join(directory, "x.lock"); });
afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  await rm(directory, { recursive: true, force: true });
});

/** Another process that asks for the lock for 50 ms and keeps what it gets. Its first line says what it got. */
async function contender(): Promise<{ child: ChildProcess; got: boolean }> {
  const lock = new URL("../dist/lock.js", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `import { acquireLock } from ${JSON.stringify(lock)}; const lock = await acquireLock(${JSON.stringify(file)}, 50); console.log(lock !== null); if (lock) setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  const [line] = await once(child.stdout!, "data") as [Buffer];
  return { child, got: line.toString().trim() === "true" };
}

describe("lock file", () => {
  it.runIf(process.platform === "darwin")("belongs to one process until that process ends, also while it is stopped, whatever the file holds", async () => {
    // What an older version leaves behind: a lease that says a live process has it for another hour.
    await writeFile(file, JSON.stringify({ pid: process.pid, token: "old", expiresAt: Date.now() + 3_600_000 }));
    const both = await Promise.all([contender(), contender()]);
    expect(both.filter(({ got }) => got)).toHaveLength(1);
    const owner = both.find(({ got }) => got)!.child;
    owner.kill("SIGSTOP");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await contender()).got).toBe(false);
    owner.kill("SIGCONT");
    expect((await contender()).got).toBe(false);
    owner.kill("SIGKILL");
    await once(owner, "exit");
    expect((await contender()).got).toBe(true);
  }, 30_000);

  it("is no longer held once another file is in its place", async () => {
    const lock = (await acquireLock(file, 60_000))!;
    expect(await lock.held()).toBe(true);
    await rm(file);
    await writeFile(file, "");
    expect(await lock.held()).toBe(false);
    await lock.release();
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
