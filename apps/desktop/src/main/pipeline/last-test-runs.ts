/**
 * The last run of each command, the most recent last. A later run takes the place of an earlier one only when
 * `replaces` says that it shows something new. Every list of last runs is built here.
 */
export function lastTestRuns<T>(runs: Iterable<T>, commandOf: (run: T) => string, replaces: (run: T, last: T) => boolean): T[] {
  const byCommand = new Map<string, T>();
  for (const run of runs) {
    const command = commandOf(run);
    const last = byCommand.get(command);
    if (last !== undefined && !replaces(run, last)) continue;
    byCommand.delete(command);
    byCommand.set(command, run);
  }
  return [...byCommand.values()];
}
