import type { testRunOutcome } from "@jevcode/contracts";

/**
 * The last run of each test command, the most recent last. A run that executed no test proves nothing, so it never
 * replaces an earlier result of its command. Every list of last runs is built here.
 */
export function lastTestRuns<T>(
  runs: Iterable<T>,
  commandOf: (run: T) => string,
  outcomeOf: (run: T) => ReturnType<typeof testRunOutcome>,
): T[] {
  const last = new Map<string, T>();
  for (const run of runs) {
    const command = commandOf(run);
    if (outcomeOf(run) === "skipped" && last.has(command)) continue;
    last.delete(command);
    last.set(command, run);
  }
  return [...last.values()];
}
