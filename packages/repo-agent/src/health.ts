import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { clean, replaceFile } from "./io.js";
import { withLock } from "./lock.js";

/** Whether automatic briefs work at all. One file for every checkout, because a broken provider fails them all. */
const HealthSchema = z.object({
  version: z.literal(1),
  /** Automatic runs that failed in a row. */
  failures: z.number().int().nonnegative(),
  /** When the first of those failures happened, and what the last one said. */
  since: z.string().nullable(), lastError: z.string().nullable(),
  lastSuccess: z.string().nullable(),
});
type Health = z.infer<typeof HealthSchema>;

/** One failure can be a passing outage; this many in a row need a person. */
const ALERT_AFTER = 3;
const healthPath = (directory: string): string => path.join(directory, "health.json");

async function readHealth(directory: string): Promise<Health> {
  try { return HealthSchema.parse(JSON.parse(await readFile(healthPath(directory), "utf8"))); }
  catch { return { version: 1, failures: 0, since: null, lastError: null, lastSuccess: null }; }
}

/** Runs in different checkouts end at the same time, and each counts from what the last one wrote. */
async function updateHealth(directory: string, change: (health: Health) => Health): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await withLock(`${healthPath(directory)}.lock`, async () => {
    await replaceFile(healthPath(directory), JSON.stringify(change(await readHealth(directory))));
  });
}

export async function recordSuccess(directory: string, now: Date): Promise<void> {
  await updateHealth(directory, () => ({ version: 1, failures: 0, since: null, lastError: null, lastSuccess: now.toISOString() }));
}

/** A checkout that moved and a cancelled run say nothing about the provider or the settings. */
export async function recordFailure(directory: string, error: string, now: Date): Promise<void> {
  if (/changed during|cancelled/.test(error)) return;
  await updateHealth(directory, (health) => ({ ...health, failures: health.failures + 1, since: health.since ?? now.toISOString(), lastError: clean(error).slice(0, 400) }));
}

const minute = (iso: string): string => `${iso.slice(0, 16).replace("T", " ")} UTC`;

/** What the owner has to know before anything else, or null while automatic briefs work. */
export async function healthWarning(directory: string): Promise<string | null> {
  const health = await readHealth(directory);
  if (health.failures < ALERT_AFTER || health.since === null) return null;
  return [
    `Automatic briefs are failing: ${health.failures} runs in a row, counted over all checkouts, since ${minute(health.since)}. Last success: ${health.lastSuccess ? minute(health.lastSuccess) : "unknown"}.`,
    `Last error: ${health.lastError ?? "unknown"}`,
  ].join("\n");
}
