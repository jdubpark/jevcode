import { redactText } from "@jevcode/evidence-engine/redactor";

export * from "@jevcode/evidence-engine/redactor";

/** A copy of a JSON value with `change` applied to every string in it. Keys stay as they are. */
export function mapStrings(value: unknown, change: (text: string) => string): unknown {
  if (typeof value === "string") return change(value);
  if (Array.isArray(value)) return value.map((entry) => mapStrings(entry, change));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, mapStrings(entry, change)]));
  }
  return value;
}

/**
 * The one door for what an agent, a command or a collector reports. Every string is redacted before anything stores
 * the record, shows it or sends it to a provider. The diff of a git_hunk stays as it is: prepareDiffForStorage
 * redacted it line by line and hashed the original.
 */
export function redactRecord<T extends object>(record: T): { record: T; count: number } {
  let count = 0;
  const { diff, ...rest } = record as T & { diff?: unknown };
  const redacted = mapStrings(rest, (text) => {
    const result = redactText(text);
    count += result.count;
    return result.text;
  }) as object;
  return { record: (diff === undefined ? redacted : { ...redacted, diff }) as T, count };
}
