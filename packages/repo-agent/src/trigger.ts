import { lstat, readdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { MAX_ACTIVITY_LOGS, readActivityText, type ActivityLog } from "./activity.js";
import { clean, hash, replaceFile } from "./io.js";

/** What asked for a brief: a session that stopped, and where its activity is. */
export interface Trigger {
  session: string | null;
  /** Transcript files. */
  logs: string[];
  /** Activity that came over a pipe: a hash and a size for each line, by which new lines are found, and the log for the brief. */
  stdin: { lines: [hash: string, bytes: number][]; read: () => Promise<ActivityLog> } | null;
}

/** A trigger that waits for the run that has the lock. Only cleaned activity is kept. */
const WaitingSchema = z.object({
  session: z.string().nullable(), logs: z.array(z.string()),
  stdin: z.object({
    lines: z.array(z.tuple([z.string(), z.number()])),
    log: z.object({
      source: z.string(), records: z.array(z.object({ source: z.string(), line: z.number(), text: z.string(), occurrences: z.number() })),
      linesRead: z.number(), omitted: z.number(), truncated: z.boolean(),
    }),
  }).nullable(),
});

export function triggerOf({ session, logs, activityText }: { session: string | null; logs: string[]; activityText?: string }): Trigger {
  return {
    session, logs: logs.map((file) => path.resolve(file)),
    stdin: activityText === undefined ? null : {
      lines: activityText.split("\n").filter((line) => line.trim() !== "").map((line) => [hash(clean(line)), Buffer.byteLength(line) + 1]),
      read: () => readActivityText(activityText, "stdin"),
    },
  };
}

/** How many of the logs that one brief can read these triggers take. */
export const logCount = (triggers: Trigger[]): number => new Set(triggers.flatMap(({ logs }) => logs)).size + triggers.filter(({ stdin }) => stdin !== null).length;

/** Leaves a trigger for the run that has the lock. `base` is the path that the state files of the checkout start with. */
export async function leaveTrigger(base: string, { session, logs, stdin }: Trigger): Promise<void> {
  const waiting: z.infer<typeof WaitingSchema> = { session, logs, stdin: stdin && { lines: stdin.lines, log: await stdin.read() } };
  await replaceFile(`${base}.pending.${hash(JSON.stringify([session, logs, stdin !== null]))}`, JSON.stringify(waiting));
}

/** The markers that wait. An older version leaves an empty one, which says no more than that something stopped. */
export async function waitingTriggers(base: string): Promise<string[]> {
  const files = await readdir(path.dirname(base));
  return files.filter((file) => file.startsWith(`${path.basename(base)}.pending`) && !file.endsWith(".tmp")).map((file) => path.join(path.dirname(base), file));
}

async function readTrigger(file: string): Promise<Trigger> {
  try {
    const { session, logs, stdin } = WaitingSchema.parse(JSON.parse(await readFile(file, "utf8")));
    const present = await Promise.all(logs.map(async (log) => (await lstat(log).catch(() => null))?.isFile() ? [log] : []));
    return { session, logs: present.flat(), stdin: stdin && { lines: stdin.lines, read: () => Promise.resolve(stdin.log) } };
  } catch { return { session: null, logs: [], stdin: null }; }
}

/** Takes the triggers that wait, as many as one brief can read. The others stay for the next run. */
export async function takeTriggers(base: string): Promise<Trigger[]> {
  const taken: Trigger[] = [];
  for (const file of await waitingTriggers(base)) {
    if (logCount([...taken, await readTrigger(file)]) > MAX_ACTIVITY_LOGS) continue;
    // Renamed first, so that a newer marker of the same session is not removed instead of this one.
    const mine = `${file}.${process.pid}.tmp`;
    if (!(await rename(file, mine).then(() => true, () => false))) continue;
    taken.push(await readTrigger(mine));
    await rm(mine, { force: true });
  }
  return taken;
}
