import type { EvidenceFact, TestFailure } from "@jevcode/contracts";

import {
  resolveCollectorConfig,
  sinkFacts,
  type CollectorContext,
  type CollectorOptions,
  type FactSink,
} from "../sink.js";

export type TestRunnerName = "vitest" | "jest" | "pytest";

export interface ParsedTestOutput {
  runner: TestRunnerName;
  passed: number;
  failed: number;
  skipped: number;
  failures: TestFailure[];
}

const COUNT = String.raw`\d+ (?:passed|failed|errors?|skipped|todo|xfailed|xpassed|deselected)\b`;
const VITEST_SUMMARY = new RegExp(String.raw`^\s*Tests\s+(?=.*${COUNT})(.+)$`, "gm");
const VITEST_FILES = new RegExp(String.raw`^\s*Test Files\s+(?=.*${COUNT})(.+)$`, "gm");
const JEST_SUMMARY = /^\s*Tests:\s+(.+)$/gm;
const JEST_SUITES = /^\s*Test Suites:\s+(.+)$/gm;
// "=== 1 failed, 2 passed in 0.94s ===", and the same without the rules under -q.
const PYTEST_SUMMARY = new RegExp(String.raw`^=*\s*(?=.*${COUNT})(\d+ [a-z]+(?:, \d+ [a-z]+)*) in \d[\d.]*s\b`, "gm");
const SUMMARIES = [VITEST_SUMMARY, VITEST_FILES, JEST_SUMMARY, JEST_SUITES, PYTEST_SUMMARY];

const SUITE_FAILED = "Test suite failed to run";

// pnpm -r starts every line with "<package directory> <script>: ".
const PACKAGE_PREFIX = /^(\S+) [\w:.-]+:(?: |$)/;

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function has(pattern: RegExp, text: string): boolean {
  return text.search(pattern) !== -1;
}

export function detectTestRunner(text: string): TestRunnerName | null {
  if (has(PYTEST_SUMMARY, text) || /short test summary info/.test(text)) return "pytest";
  if (has(JEST_SUMMARY, text)) return "jest";
  if (has(VITEST_SUMMARY, text) || has(VITEST_FILES, text)) return "vitest";
  return null;
}

/** Adds up a count over every summary line: one command can run several suites. */
function countOf(text: string, summary: RegExp, word: string): number {
  let total = 0;
  for (const line of text.matchAll(summary)) {
    const match = new RegExp(`(\\d+)\\s+${word}\\b`).exec(line[1] ?? "");
    if (match) total += Number.parseInt(match[1] ?? "0", 10);
  }
  return total;
}

/** A suite that cannot load fails no test, so its count comes from the listed failures or the file summary. */
function result(
  runner: TestRunnerName,
  counts: { passed: number; failed: number; skipped: number; failedFiles: number },
  failures: TestFailure[],
): ParsedTestOutput {
  return {
    runner,
    passed: counts.passed,
    failed: counts.failed || failures.length || counts.failedFiles,
    skipped: counts.skipped,
    // Output cut at the start can lack the line that names the file.
    failures: failures.filter((failure) => failure.file !== "" && failure.testName !== ""),
  };
}

function parseVitestOutput(text: string): ParsedTestOutput {
  const failed = countOf(text, VITEST_SUMMARY, "failed");
  const passed = countOf(text, VITEST_SUMMARY, "passed");
  let skipped = countOf(text, VITEST_SUMMARY, "skipped");
  if (skipped === 0) {
    let total = 0;
    for (const line of text.matchAll(VITEST_SUMMARY)) total += Number.parseInt(/\((\d+)\)/.exec(line[1] ?? "")?.[1] ?? "0", 10);
    skipped = Math.max(0, total - failed - passed);
  }
  return result("vitest", { passed, failed, skipped, failedFiles: countOf(text, VITEST_FILES, "failed") }, parseVitestFailures(text));
}

function parseVitestFailures(text: string): TestFailure[] {
  const failures: TestFailure[] = [];
  // "FAIL  a.test.ts > name", or "FAIL  a.test.ts [ a.test.ts ]" for a file that cannot load.
  const failMarker = /^[ \t]*FAIL\s+(?:(.+?)\s+>\s+(.+?)|(\S+)\s+\[ .+ \])\s*$/gm;
  let match: RegExpExecArray | null;
  const lines = text.split(/\r?\n/);
  while ((match = failMarker.exec(text)) !== null) {
    const file = match[1] ?? match[3] ?? "";
    const testName = match[2] ?? SUITE_FAILED;
    const startLine = lineIndexAt(lines, match.index);
    const message = collectMessageLines(lines, startLine + 1, "FAIL");
    failures.push({ file, testName, message });
  }
  return failures;
}

function lineIndexAt(lines: string[], charIndex: number): number {
  let position = 0;
  for (let i = 0; i < lines.length; i++) {
    position += lines[i]!.length + 1;
    if (position > charIndex) return i;
  }
  return lines.length - 1;
}

function collectMessageLines(
  lines: string[],
  start: number,
  stopMarkerPrefix: string,
): string {
  const message: string[] = [];
  for (let i = start; i < lines.length && message.length < 12; i++) {
    const line = lines[i] ?? "";
    if (!line.trim()) break;
    if (line.startsWith(stopMarkerPrefix)) break;
    if (/^(Test Files|Tests|⎯|Snapshots|Time:)/.test(line.trim())) break;
    message.push(line.trim());
  }
  return message.join("\n");
}

function parseJestOutput(text: string): ParsedTestOutput {
  const count = (word: string) => countOf(text, JEST_SUMMARY, word);
  return result(
    "jest",
    { passed: count("passed"), failed: count("failed"), skipped: count("skipped"), failedFiles: countOf(text, JEST_SUITES, "failed") },
    parseJestFailures(text),
  );
}

function parseJestFailures(text: string): TestFailure[] {
  const failures: TestFailure[] = [];
  const lines = text.split(/\r?\n/);
  let currentFile: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const failFile = /^[ \t]*FAIL\s+(.+?)\s*$/.exec(line);
    if (failFile) {
      currentFile = failFile[1] ?? "";
      continue;
    }
    const bullet = /^\s*●\s+(.+)$/.exec(line);
    if (!bullet) continue;
    const testName = (bullet[1] ?? "").trim();
    const message = collectJestMessage(lines, i + 1);
    failures.push({ file: currentFile ?? "", testName, message });
  }
  return failures;
}

function collectJestMessage(lines: string[], start: number): string {
  const parts: string[] = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed) {
      if (parts.length > 0) parts.push("");
      continue;
    }
    if (trimmed.startsWith("●")) break;
    if (/^(PASS|FAIL|Test Suites|Tests:|Snapshots:|Time:)\b/.test(trimmed)) break;
    const indent = /^[ \t]*/.exec(line)?.[0].length ?? 0;
    if (indent < 4) break;
    parts.push(trimmed);
    if (parts.length > 30) break;
  }
  while (parts.length > 0 && parts.at(-1) === "") parts.pop();
  return parts.join("\n");
}

function parsePytestOutput(text: string): ParsedTestOutput {
  const count = (word: string) => countOf(text, PYTEST_SUMMARY, word);
  return result(
    "pytest",
    { passed: count("passed"), failed: count("failed") + count("errors?"), skipped: count("skipped"), failedFiles: 0 },
    parsePytestFailures(text),
  );
}

function parsePytestFailures(text: string): TestFailure[] {
  const failures: TestFailure[] = [];
  // An ERROR line names a file that cannot be imported, or a test whose setup failed.
  const marker = /^[ \t]*(?:FAILED\s+(?=\S+::)|ERROR\s+(?=\S+\.py))(\S+?)(?:::(\S+))?(?:\s+-\s+(.+))?\s*$/gm;
  let match: RegExpExecArray | null;
  while ((match = marker.exec(text)) !== null) {
    failures.push({
      file: match[1] ?? "",
      testName: match[2] ?? SUITE_FAILED,
      message: match[3] ?? "",
    });
  }
  return failures;
}

const PARSERS = { vitest: parseVitestOutput, jest: parseJestOutput, pytest: parsePytestOutput };

/** Splits interleaved pnpm -r output into one text per package. Text without such prefixes stays whole. */
function packageSections(text: string): Map<string, string> {
  const lines = text.replace(ANSI, "").split(/\r?\n/);
  const prefixes = new Set<string>();
  for (const line of lines) {
    const prefix = PACKAGE_PREFIX.exec(line);
    if (prefix === null) continue;
    const rest = line.slice(prefix[0].length);
    if (SUMMARIES.some((summary) => has(summary, rest))) prefixes.add(prefix[0].trimEnd());
  }
  const sections = new Map<string, string>();
  for (const line of lines) {
    const prefix = PACKAGE_PREFIX.exec(line);
    const known = prefix !== null && prefixes.has(prefix[0].trimEnd());
    const directory = known ? (prefix[1] ?? "") : "";
    const rest = known ? line.slice(prefix[0].length) : line;
    sections.set(directory, `${sections.get(directory) ?? ""}${rest}\n`);
  }
  return sections;
}

export function parseTestOutput(
  text: string,
  forcedRunner?: TestRunnerName,
): ParsedTestOutput | null {
  const parts: ParsedTestOutput[] = [];
  for (const [directory, section] of packageSections(text)) {
    const runner = forcedRunner ?? detectTestRunner(section);
    if (runner === null) continue;
    const parsed = PARSERS[runner](section);
    if (directory !== "" && directory !== ".") {
      for (const failure of parsed.failures) {
        if (!failure.file.startsWith("/")) failure.file = `${directory}/${failure.file}`;
      }
    }
    parts.push(parsed);
  }
  const first = parts[0];
  if (first === undefined) return null;
  const sum = (count: "passed" | "failed" | "skipped") => parts.reduce((total, part) => total + part[count], 0);
  return {
    runner: first.runner,
    passed: sum("passed"),
    failed: sum("failed"),
    skipped: sum("skipped"),
    failures: parts.flatMap((part) => part.failures),
  };
}

export interface TestCollectorOptions extends CollectorOptions {}

export interface TestCollector {
  readonly sink: FactSink;
  readonly facts: readonly EvidenceFact[];
  // sourceCallId: the agent call whose output this is (command_completed.callId).
  // exitCode: that call's exit code; a negative one means the agent gave none.
  collect(
    text: string,
    command: string,
    runner?: TestRunnerName,
    sourceCallId?: string,
    exitCode?: number,
  ): EvidenceFact | null;
}

export function createTestCollector(
  repoPath: string,
  opts: TestCollectorOptions = {},
): TestCollector {
  const cfg = resolveCollectorConfig(repoPath, opts);
  const ctx: CollectorContext = cfg.ctx;
  return {
    sink: cfg.sink,
    get facts(): readonly EvidenceFact[] {
      return sinkFacts(cfg.sink);
    },
    collect(
      text: string,
      command: string,
      runner?: TestRunnerName,
      sourceCallId?: string,
      exitCode?: number,
    ): EvidenceFact | null {
      const parsed = parseTestOutput(text, runner);
      if (!parsed) return null;
      const fact: EvidenceFact = {
        type: "test_result",
        repoId: ctx.repoId,
        sessionId: ctx.sessionId,
        runner: parsed.runner,
        command,
        passed: parsed.passed,
        failed: parsed.failed,
        skipped: parsed.skipped,
        failures: parsed.failures,
        ...(exitCode !== undefined && exitCode >= 0 ? { exitCode } : {}),
        ...(sourceCallId !== undefined && sourceCallId !== "" ? { sourceCallId } : {}),
        ts: cfg.now(),
      };
      cfg.sink.push(fact);
      return fact;
    },
  };
}
