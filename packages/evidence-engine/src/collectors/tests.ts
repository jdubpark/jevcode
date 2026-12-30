import type { EvidenceFact, TestFailure } from "@jevcode/contracts";

import { redactText } from "../redactor.js";
import {
  resolveCollectorConfig,
  sinkFacts,
  type CollectorContext,
  type CollectorOptions,
  type FactSink,
} from "../sink.js";

export type TestRunnerName = "vitest" | "jest" | "pytest" | "go";

export interface ParsedTestOutput {
  /** Every runner whose result is in the output: "vitest", or "vitest, pytest". */
  runner: string;
  passed: number;
  failed: number;
  skipped: number;
  failures: TestFailure[];
}

type RunnerResult = Omit<ParsedTestOutput, "runner">;

const COUNT = String.raw`\d+ (?:passed|failed|errors?|skipped|todo|xfailed|xpassed|deselected)\b`;
const VITEST_SUMMARY = new RegExp(String.raw`^\s*Tests\s+(?=.*${COUNT})(.+)$`, "gm");
const VITEST_FILES = new RegExp(String.raw`^\s*Test Files\s+(?=.*${COUNT})(.+)$`, "gm");
// Errors outside a test, such as an unhandled rejection. They fail a run whose tests all pass.
const VITEST_ERRORS = /^\s*Errors\s+(\d+ errors?)\s*$/gm;
const VITEST_LIST = /^.*⎯ Failed (?:Tests|Suites) \d+ ⎯/m;
const JEST_SUMMARY = /^\s*Tests:\s+(?=.*\d+ total\b)(.+)$/gm;
const JEST_SUITES = /^\s*Test Suites:\s+(?=.*\d+ total\b)(.+)$/gm;
// "=== 1 failed, 2 passed in 0.94s ===", and the same without the rules under -q.
const PYTEST_LIST = /^=+ short test summary info =+/m;
const PYTEST_SUMMARY = new RegExp(String.raw`^=*\s*(?=.*${COUNT})(\d+ [a-z]+(?:, \d+ [a-z]+)*) in \d[\d.]*s\b`, "gm");
// "ok  \texample.com/a\t0.2s", "FAIL\texample.com/b [build failed]".
const GO_PACKAGE = /^(ok|FAIL) *\t(\S.*)$/;
const GO_TEST = /^--- (PASS|FAIL|SKIP): /;
// A line that only a runner prints: its totals, or the start of its list of failures.
const RUNNER_LINES = [
  VITEST_SUMMARY, VITEST_FILES, VITEST_LIST, JEST_SUMMARY, JEST_SUITES, /^FAIL +\S/, PYTEST_SUMMARY, PYTEST_LIST, GO_PACKAGE, GO_TEST,
];

const SUITE_FAILED = "Test suite failed to run";

// pnpm -r starts every line with "<package directory> <script>: ".
const PACKAGE_PREFIX = /^(\S+) [\w:.-]+:(?: |$)/;

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function has(pattern: RegExp, text: string): boolean {
  return text.search(pattern) !== -1;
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

/**
 * A run's totals say how many tests failed. When they count none, `listed` still holds failures: those of a run
 * before it that stopped, or ran quietly, without printing totals.
 */
function result(counts: Omit<RunnerResult, "failures">, failures: TestFailure[], listed: TestFailure[]): RunnerResult {
  // Output cut at the start can lack the line that names the file.
  const named = (counts.failed > 0 ? failures : listed).filter((failure) => failure.file !== "" && failure.testName !== "");
  return { ...counts, failed: counts.failed || named.length, failures: named };
}

/** The text from the heading of a runner's list of failures on. Empty without one. */
function listIn(text: string, heading: RegExp): string {
  const at = text.search(heading);
  return at < 0 ? "" : text.slice(at);
}

function parseVitestOutput(text: string): RunnerResult | null {
  const list = listIn(text, VITEST_LIST);
  if (list === "" && !has(VITEST_SUMMARY, text) && !has(VITEST_FILES, text)) return null;
  const failedTests = countOf(text, VITEST_SUMMARY, "failed");
  const passed = countOf(text, VITEST_SUMMARY, "passed");
  let skipped = countOf(text, VITEST_SUMMARY, "skipped");
  if (skipped === 0) {
    let total = 0;
    for (const line of text.matchAll(VITEST_SUMMARY)) total += Number.parseInt(/\((\d+)\)/.exec(line[1] ?? "")?.[1] ?? "0", 10);
    skipped = Math.max(0, total - failedTests - passed);
  }
  // A file that cannot load fails no test.
  const failed = failedTests || countOf(text, VITEST_FILES, "failed") || countOf(text, VITEST_ERRORS, "errors?");
  return result({ passed, failed, skipped }, parseVitestFailures(text), parseVitestFailures(list));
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

function parseJestOutput(text: string): RunnerResult | null {
  // Every failure stands under the FAIL line of its file.
  const failures = parseJestFailures(text);
  if (failures.length === 0 && !has(JEST_SUMMARY, text)) return null;
  const count = (word: string) => countOf(text, JEST_SUMMARY, word);
  // A suite that cannot run fails no test.
  const failed = count("failed") || countOf(text, JEST_SUITES, "failed");
  return result({ passed: count("passed"), failed, skipped: count("skipped") }, failures, failures);
}

function parseJestFailures(text: string): TestFailure[] {
  const failures: TestFailure[] = [];
  const lines = text.split(/\r?\n/);
  // The failed file whose report the lines belong to. A passed file has headings too, such as its console output.
  let currentFile: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const report = /^[ \t]*(PASS|FAIL)\s+(?:\.\/)?(.+?)(?: \([^()]*\))?\s*$/.exec(line);
    if (report) {
      currentFile = report[1] === "FAIL" ? (report[2] ?? "") : null;
      continue;
    }
    // Deeper bullets are printed by the code under test.
    const testName = /^ {2}● +(.+?)\s*$/.exec(line)?.[1];
    if (testName === undefined || currentFile === null) continue;
    const message = collectJestMessage(lines, i + 1);
    // The heading above what a failed file wrote to the console.
    if (testName === "Console" && message.startsWith("console.")) continue;
    failures.push({ file: currentFile, testName, message });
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

function parsePytestOutput(text: string): RunnerResult | null {
  const list = listIn(text, PYTEST_LIST);
  if (list === "" && !has(PYTEST_SUMMARY, text)) return null;
  const count = (word: string) => countOf(text, PYTEST_SUMMARY, word);
  return result(
    { passed: count("passed"), failed: count("failed") + count("errors?"), skipped: count("skipped") },
    parsePytestFailures(text),
    parsePytestFailures(list),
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

/**
 * go names a failing test by its package, not by a path in the repository, so only the counts are kept.
 * Without -v it does not list the tests that passed; such a package counts as one.
 */
function parseGoOutput(text: string): RunnerResult | null {
  const counts = { passed: 0, failed: 0, skipped: 0 };
  // The tests listed since the last package line.
  let listed = { PASS: 0, FAIL: 0, SKIP: 0 };
  let packages = 0;
  for (const line of text.split(/\r?\n/)) {
    const test = GO_TEST.exec(line);
    if (test) {
      listed[test[1] as keyof typeof listed] += 1;
      continue;
    }
    const pack = GO_PACKAGE.exec(line);
    if (!pack) continue;
    packages += 1;
    const silent = listed.PASS + listed.SKIP === 0 && !(pack[2] ?? "").includes("[no tests to run]");
    counts.passed += pack[1] === "ok" && silent ? 1 : listed.PASS;
    // A package that does not build, or panics, lists no failing test. A failure listed before an "ok" is from a
    // test binary that ran on its own and printed no package line.
    counts.failed += Math.max(pack[1] === "FAIL" ? 1 : 0, listed.FAIL);
    counts.skipped += listed.SKIP;
    listed = { PASS: 0, FAIL: 0, SKIP: 0 };
  }
  counts.failed += listed.FAIL;
  return packages === 0 ? null : { ...counts, failures: [] };
}

/** `between` splits the output where one run of the runner ends and the next one starts. */
const PARSERS: Record<TestRunnerName, { between: RegExp; parse: (run: string) => RunnerResult | null }> = {
  vitest: { between: /^(?=[ \t]*RUN[ \t]+v\d)/m, parse: parseVitestOutput },
  jest: { between: /(?<=^[ \t]*Tests:.*\d+ total\b.*\n)/m, parse: parseJestOutput },
  // -qq prints no totals, so a new list of failures starts a run too.
  pytest: { between: /^(?==+ short test summary info =)|(?<=^=*[ \t]*\d+ [a-z]+(?:, \d+ [a-z]+)* in \d[\d.]*s\b.*\n)/m, parse: parsePytestOutput },
  go: { between: /(?!)/, parse: parseGoOutput },
};

/** Splits interleaved pnpm -r output into one text per package. Text without such prefixes stays whole. */
function packageSections(text: string): Map<string, string> {
  const lines = text.replace(ANSI, "").split(/\r?\n/);
  const prefixes = new Set<string>();
  for (const line of lines) {
    const prefix = PACKAGE_PREFIX.exec(line);
    if (prefix === null) continue;
    const rest = line.slice(prefix[0].length);
    if (RUNNER_LINES.some((pattern) => has(pattern, rest))) prefixes.add(prefix[0].trimEnd());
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

/** The result of every run of the runners in one package's output. */
function runResults(directory: string, section: string, runners: readonly TestRunnerName[]): (RunnerResult & { runner: string })[] {
  const results: (RunnerResult & { runner: string })[] = [];
  for (const runner of runners) {
    for (const run of section.split(PARSERS[runner].between)) {
      const parsed = PARSERS[runner].parse(run);
      if (parsed === null) continue;
      if (directory !== "" && directory !== ".") {
        for (const failure of parsed.failures) {
          if (!failure.file.startsWith("/")) failure.file = `${directory}/${failure.file}`;
        }
      }
      results.push({ ...parsed, runner });
    }
  }
  return results;
}

/**
 * Adds up the result of every run in the output: one failure anywhere is a failure of the command. The output as it
 * was printed gives the counts only. The failures are read from it after redaction, because a message that is cut out
 * and trimmed first no longer shows which of its lines belong to a secret.
 */
export function parseTestOutput(
  text: string,
  forcedRunner?: TestRunnerName,
): ParsedTestOutput | null {
  const runners = forcedRunner === undefined ? (Object.keys(PARSERS) as TestRunnerName[]) : [forcedRunner];
  const sections = [...packageSections(text)];
  const parts = sections.flatMap(([directory, section]) => runResults(directory, section, runners));
  if (parts.length === 0) return null;
  const sum = (count: "passed" | "failed" | "skipped") => parts.reduce((total, part) => total + part[count], 0);
  return {
    runner: [...new Set(parts.map((part) => part.runner))].join(", "),
    passed: sum("passed"),
    failed: sum("failed"),
    skipped: sum("skipped"),
    failures: sections.flatMap(([directory, section]) =>
      runResults(directory, redactText(section).text, runners).flatMap((part) => part.failures)),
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
