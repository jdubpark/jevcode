import { commandEndedInFailure, type EvidenceFact, type TestFailure } from "@jevcode/contracts";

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

type RunCounts = Pick<ParsedTestOutput, "passed" | "failed" | "skipped">;

/** `listed`: it stands where the runner lists its failures, so the code under test did not print it. */
type FoundFailure = TestFailure & { listed: boolean };

const COUNT = String.raw`\d+ (?:passed|failed|errors?|skipped|todo|xfailed|xpassed|deselected)\b`;
const VITEST_SUMMARY = new RegExp(String.raw`^[ \t]*Tests\s+(?=.*${COUNT})(.+)$`, "gm");
const VITEST_FILES = new RegExp(String.raw`^[ \t]*Test Files\s+(?=.*${COUNT})(.+)$`, "gm");
// Errors outside a test, such as an unhandled rejection. They fail a run whose tests all pass.
const VITEST_ERRORS = /^[ \t]*Errors\s+(\d+ errors?)\s*$/gm;
const VITEST_LIST = /⎯ Failed (?:Tests|Suites) \d+ ⎯/;
const JEST_SUMMARY = /^[ \t]*Tests:\s+(?=.*\d+ total\b)(.+)$/gm;
const JEST_SUITES = /^[ \t]*Test Suites:\s+(?=.*\d+ total\b)(.+)$/gm;
// "=== 1 failed, 2 passed in 0.94s ===", and the same without the rules under -q.
const PYTEST_LIST = /^=+ short test summary info =+/m;
const PYTEST_SUMMARY = new RegExp(String.raw`^=*[ \t]*(?=.*${COUNT})(\d+ [a-z]+(?:, \d+ [a-z]+)*) in \d[\d.]*s\b`, "gm");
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

function parseVitestCounts(text: string): RunCounts | null {
  if (!has(VITEST_LIST, text) && !has(VITEST_SUMMARY, text) && !has(VITEST_FILES, text)) return null;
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
  return { passed, failed, skipped };
}

function parseVitestFailures(text: string): FoundFailure[] {
  const failures: FoundFailure[] = [];
  const lines = text.split(/\r?\n/);
  let listed = false;
  for (const [index, line] of lines.entries()) {
    listed ||= VITEST_LIST.test(line);
    const heading = /^[ \t]*FAIL\s+(\S.*)$/.exec(line.trimEnd())?.[1];
    if (heading === undefined) continue;
    // "FAIL  a.test.ts > name", or "FAIL  a.test.ts [ a.test.ts ]" for a file that cannot load.
    const separator = heading.indexOf(" > ");
    const file = separator < 0 ? /^(\S+)\s+\[ .+ \]$/.exec(heading)?.[1] : heading.slice(0, separator).trimEnd();
    if (file === undefined) continue;
    const testName = separator < 0 ? SUITE_FAILED : heading.slice(separator + 3).trimStart();
    failures.push({ file, testName, message: collectMessageLines(lines, index + 1, "FAIL"), listed });
  }
  return failures;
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

function parseJestCounts(text: string): RunCounts | null {
  if (!has(JEST_SUMMARY, text) && parseJestFailures(text).length === 0) return null;
  const count = (word: string) => countOf(text, JEST_SUMMARY, word);
  // A suite that cannot run fails no test.
  return { passed: count("passed"), failed: count("failed") || countOf(text, JEST_SUITES, "failed"), skipped: count("skipped") };
}

/** Every failure stands under the FAIL line of its file, so each of them is listed. */
function parseJestFailures(text: string): FoundFailure[] {
  const failures: FoundFailure[] = [];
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
    failures.push({ file: currentFile, testName, message, listed: true });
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

function parsePytestCounts(text: string): RunCounts | null {
  if (!has(PYTEST_LIST, text) && !has(PYTEST_SUMMARY, text)) return null;
  const count = (word: string) => countOf(text, PYTEST_SUMMARY, word);
  return { passed: count("passed"), failed: count("failed") + count("errors?"), skipped: count("skipped") };
}

function parsePytestFailures(text: string): FoundFailure[] {
  const failures: FoundFailure[] = [];
  let listed = false;
  for (const line of text.split(/\r?\n/)) {
    listed ||= PYTEST_LIST.test(line);
    // An ERROR line names a file that cannot be imported, or a test whose setup failed.
    const match = /^[ \t]*(?:FAILED\s+(?=\S+::)|ERROR\s+(?=\S+\.py))(\S+?)(?:::(\S+))?(?:\s+-\s+(.+))?$/.exec(line.trimEnd());
    if (match) failures.push({ file: match[1] ?? "", testName: match[2] ?? SUITE_FAILED, message: match[3] ?? "", listed });
  }
  return failures;
}

/**
 * go names a failing test by its package, not by a path in the repository, so only the counts are kept.
 * Without -v it does not list the tests that passed; such a package counts as one.
 */
function parseGoCounts(text: string): RunCounts | null {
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
  return packages === 0 ? null : counts;
}

interface RunnerParser {
  /** Splits the output where one run of the runner ends and the next one starts. */
  between: RegExp;
  /** The totals of one run, or null when the text is not one of its runs. */
  counts: (run: string) => RunCounts | null;
  failures: (run: string) => FoundFailure[];
}

const PARSERS: Record<TestRunnerName, RunnerParser> = {
  vitest: { between: /^(?=[ \t]*RUN[ \t]+v\d)/m, counts: parseVitestCounts, failures: parseVitestFailures },
  jest: { between: /(?<=^[ \t]*Tests:.*\d+ total\b.*\n)/m, counts: parseJestCounts, failures: parseJestFailures },
  // -qq prints no totals, so a new list of failures starts a run too.
  pytest: {
    between: /^(?==+ short test summary info =)|(?<=^=*[ \t]*\d+ [a-z]+(?:, \d+ [a-z]+)* in \d[\d.]*s\b.*\n)/m,
    counts: parsePytestCounts,
    failures: parsePytestFailures,
  },
  go: { between: /(?!)/, counts: parseGoCounts, failures: () => [] },
};

/**
 * The failures one run names. Totals that count a failure confirm them all. Without one, only the listed ones hold:
 * they are of a run that stopped, or ran quietly, without printing totals.
 */
function namedFailures(parser: RunnerParser, run: string, counts: RunCounts): TestFailure[] {
  return parser.failures(run).flatMap(({ listed, ...failure }) =>
    // Output cut at the start can lack the line that names the file.
    (counts.failed > 0 || listed) && failure.file !== "" && failure.testName !== "" ? [failure] : []);
}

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

/** Every run of the runners in one package's output, with its totals. */
function* runsIn(section: string, runners: readonly TestRunnerName[]) {
  for (const runner of runners) {
    const parser = PARSERS[runner];
    for (const run of section.split(parser.between)) {
      const counts = parser.counts(run);
      if (counts !== null) yield { runner, parser, run, counts };
    }
  }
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
  const total: RunCounts = { passed: 0, failed: 0, skipped: 0 };
  const ran = new Set<TestRunnerName>();
  const failures: TestFailure[] = [];
  for (const [directory, section] of packageSections(text)) {
    let found = false;
    for (const { runner, parser, run, counts } of runsIn(section, runners)) {
      found = true;
      ran.add(runner);
      total.passed += counts.passed;
      total.failed += counts.failed || namedFailures(parser, run, counts).length;
      total.skipped += counts.skipped;
    }
    if (!found) continue;
    for (const { parser, run, counts } of runsIn(redactText(section).text, runners)) {
      for (const failure of namedFailures(parser, run, counts)) {
        const inPackage = directory !== "" && directory !== "." && !failure.file.startsWith("/");
        failures.push(inPackage ? { ...failure, file: `${directory}/${failure.file}` } : failure);
      }
    }
  }
  return ran.size === 0 ? null : { runner: [...ran].join(", "), ...total, failures };
}

export interface TestCollectorOptions extends CollectorOptions {
  /** Whether a command is known to run tests. One that gave a result before is, whatever it is called. */
  isTestCommand?: (command: string) => boolean;
}

export interface TestCollector {
  readonly sink: FactSink;
  readonly facts: readonly EvidenceFact[];
  // sourceCallId: the agent call whose output this is (command_completed.callId).
  // exitCode: that call's exit code; a negative one means the agent gave none.
  // commandFailed: the agent program reports the command as failed, whatever its exit code.
  // A test command that failed without a result gives a fact without any test. Other output without one gives null.
  collect(
    text: string,
    command: string,
    runner?: TestRunnerName,
    sourceCallId?: string,
    exitCode?: number,
    commandFailed?: true,
  ): EvidenceFact | null;
}

export function createTestCollector(
  repoPath: string,
  opts: TestCollectorOptions = {},
): TestCollector {
  const cfg = resolveCollectorConfig(repoPath, opts);
  const ctx: CollectorContext = cfg.ctx;
  const runnerByCommand = new Map<string, string>();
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
      commandFailed?: true,
    ): EvidenceFact | null {
      let parsed = parseTestOutput(text, runner);
      if (parsed === null) {
        const known = runnerByCommand.get(command) ?? (opts.isTestCommand?.(command) ? "unknown" : undefined);
        if (known === undefined || !commandEndedInFailure({ exitCode, commandFailed })) return null;
        parsed = { runner: known, passed: 0, failed: 0, skipped: 0, failures: [] };
      }
      runnerByCommand.set(command, parsed.runner);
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
        ...(commandFailed ? { commandFailed } : {}),
        ...(sourceCallId !== undefined && sourceCallId !== "" ? { sourceCallId } : {}),
        ts: cfg.now(),
      };
      cfg.sink.push(fact);
      return fact;
    },
  };
}
