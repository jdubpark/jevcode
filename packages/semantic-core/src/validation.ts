import { testRunOutcome, type EvidenceFact, type ValidationResult } from "@jevcode/contracts";

import { hashId } from "./ids.js";
import type { FailureRecord } from "./persistence.js";

export interface ExtractedValidation {
  validation: ValidationResult;
  failures: FailureRecord[];
}

export function extractTestResult(
  fact: Extract<EvidenceFact, { type: "test_result" }>,
  sessionId: string,
): ExtractedValidation {
  const key = `${fact.runner}\u0000${fact.command}\u0000${fact.ts}`;
  const validation: ValidationResult = {
    id: hashId("val", sessionId, key),
    kind: "test",
    command: fact.command,
    status: testRunOutcome(fact),
    passed: fact.passed,
    failed: fact.failed,
    skipped: fact.skipped,
    ts: fact.ts,
  };
  const failures: FailureRecord[] = fact.failures.map((failure) => ({
    id: hashId("fail", sessionId, validation.id, failure.file, failure.testName),
    sessionId,
    validationId: validation.id,
    file: failure.file,
    testName: failure.testName,
    message: failure.message,
    ts: fact.ts,
  }));
  return { validation, failures };
}

// Options that leave out some tests of the files a command names. `-m` picks a module after python, marks after pytest.
const NARROWS = /^(?:-[ktgm]|--(?:grep|testNamePattern|test-name-pattern|deselect|shard|lf|last-failed|changed))(?:=|$)/;
const RUNS_TESTS = /^(?:.*\/)?(?:vitest|jest|pytest|py\.test|test(?::[\w:.-]+)?)$/;
const FOLDER_OPTION = /^(-C|--(?:dir|cwd|prefix|root))(?:=(.*))?$/;
const PACKAGE_OPTION = /^(?:-F|--(?:filter|workspace))(?:=(.*))?$/;

/** `path` as seen from the folder that `folder` is in. */
function resolvePath(folder: string, path: string): string {
  const parts: string[] = [];
  for (const part of (path.startsWith("/") || folder === "" ? path : `${folder}/${path}`).split("/")) {
    if (part === ".." && parts.length > 0 && parts.at(-1) !== "..") parts.pop();
    else if (part !== "." && (part !== "" || parts.length === 0)) parts.push(part);
  }
  return parts.join("/");
}

/** The simple commands in a shell line, each with its words and the folder it runs in. A package filter counts as a folder. */
function simpleCommands(line: string): { folder: string; words: string[] }[] {
  const commands: { folder: string; words: string[] }[] = [];
  let current = "";
  for (const part of line.split(/&&|\|\||[;|\n]/)) {
    const words = part.split(/[\s"'`()]+/).filter((word) => word !== "");
    if (words.at(-2) === "cd") {
      current = resolvePath(current, words.at(-1) ?? "");
      continue;
    }
    let folder = current;
    words.forEach((word, index) => {
      const inFolder = FOLDER_OPTION.exec(word);
      const inPackage = PACKAGE_OPTION.exec(word);
      if (inFolder) folder = resolvePath(folder, inFolder[2] ?? words[index + 1] ?? "");
      if (inPackage) folder = resolvePath(folder, `<${inPackage[1] ?? words[index + 1] ?? ""}>`);
    });
    if (words.length > 0) commands.push({ folder, words });
  }
  return commands;
}

const runsTests = (command: { words: string[] }): boolean => command.words.some((word) => RUNS_TESTS.test(word));

/**
 * True when a passing command ran the failing test by name: it names the test's file, or the test itself, and leaves no
 * test of that file out. `failedIn` is the command that reported the failure, because the runner prints the file as seen
 * from its own folder. When either is unclear the answer is no, and the failure stands.
 */
export function runsFailedTest(passing: string, failure: Pick<FailureRecord, "file" | "testName">, failedIn: string): boolean {
  if (!passing.includes(failure.file.slice(failure.file.lastIndexOf("/") + 1))) return false;
  const failing = simpleCommands(failedIn);
  const tested = failing.filter(runsTests);
  const folders = new Set((tested.length > 0 ? tested : failing).map((command) => command.folder));
  if (folders.size !== 1) return false;
  const file = resolvePath([...folders][0] ?? "", failure.file);
  return simpleCommands(passing).filter(runsTests).some(({ folder, words }) =>
    !words.some((word, index) => NARROWS.test(word) && !(word === "-m" && /python[\d.]*$/.test(words[index - 1] ?? ""))) &&
    words.some((word) => [file, `${file}::${failure.testName}`].includes(resolvePath(folder, word))));
}
