/** A task on one line: its first line, with "…" when more lines follow. The full text belongs in the tooltip. */
export function promptFirstLine(prompt: string): string {
  const trimmed = prompt.trim();
  const lineEnd = trimmed.search(/\r?\n/);
  return lineEnd === -1 ? trimmed : `${trimmed.slice(0, lineEnd).trimEnd()} …`;
}
