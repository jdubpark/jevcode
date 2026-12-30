import { describe, expect, it } from "vitest";

import { createTestCollector, parseTestOutput } from "./tests.js";

const VITEST_OUTPUT = `
 RUN  v3.0.5 /srv/repo/rate-limit

 ✓ src/ok.test.ts (2 tests) 3ms
 ❯ src/bad.test.ts (2 tests | 1 failed) 5ms
   × sums two numbers 2ms

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯

FAIL  src/bad.test.ts > sums two numbers
AssertionError: expected 2 to be 3
 ❯ src/bad.test.ts:4:15
    2|   const result = sum(1, 1)

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯

 Test Files  1 failed | 1 passed (2)
      Tests  1 failed | 2 passed (3)
   Start at  09:15:00
   Duration  412ms
`;

const VITEST_ALL_GREEN = `
 Test Files  2 passed (2)
      Tests  4 passed (4)
`;

const JEST_OUTPUT = `
PASS  src/ok.test.ts
  ✓ adds positive numbers

FAIL  src/bad.test.ts
  ● adds positive numbers
    expect(received).toBe(expected)

    Expected: 3
    Received: 2

  ● divides
    division by zero is undefined

Test Suites: 1 failed, 1 passed, 2 total
Tests:       2 failed, 3 passed, 1 skipped, 6 total
Snapshots:   0 total
Time:        1.2s
`;

const PYTEST_OUTPUT = `
============================= test session starts =============================
platform darwin -- Python 3.12.0, pytest-8.0.0
collected 5 items

tests/test_math.py::test_add PASSED                                    [ 20%]
tests/test_math.py::test_sub PASSED                                    [ 40%]
tests/test_math.py::test_bad FAILED                                    [ 60%]
tests/test_math.py::test_skip SKIPPED (reason)                         [ 80%]
tests/test_math.py::test_mul PASSED                                    [100%]

=================================== FAILURES ===================================
___________________________________ test_bad ___________________________________

    def test_bad():
        assert 2 == 3
>       assert 2 == 3
E       assert 2 == 3

tests/test_math.py:10: AssertionError
=========================== short test summary info ============================
FAILED tests/test_math.py::test_bad - assert 2 == 3
========================= 3 passed, 1 failed, 1 skipped in 1.05s ==========================
`;

describe("parseTestOutput - vitest", () => {
  it("parses counts and failures", () => {
    const parsed = parseTestOutput(VITEST_OUTPUT);
    expect(parsed).not.toBeNull();
    expect(parsed?.runner).toBe("vitest");
    expect(parsed?.passed).toBe(2);
    expect(parsed?.failed).toBe(1);
    expect(parsed?.skipped).toBe(0);
    expect(parsed?.failures).toEqual([
      {
        file: "src/bad.test.ts",
        testName: "sums two numbers",
        message: expect.stringContaining("expected 2 to be 3"),
      },
    ]);
  });

  it("parses all-green output", () => {
    const parsed = parseTestOutput(VITEST_ALL_GREEN);
    expect(parsed?.runner).toBe("vitest");
    expect(parsed?.passed).toBe(4);
    expect(parsed?.failed).toBe(0);
    expect(parsed?.skipped).toBe(0);
    expect(parsed?.failures).toEqual([]);
  });
});

describe("parseTestOutput - jest", () => {
  it("parses counts and failures", () => {
    const parsed = parseTestOutput(JEST_OUTPUT);
    expect(parsed?.runner).toBe("jest");
    expect(parsed?.passed).toBe(3);
    expect(parsed?.failed).toBe(2);
    expect(parsed?.skipped).toBe(1);
    expect(parsed?.failures).toEqual([
      {
        file: "src/bad.test.ts",
        testName: "adds positive numbers",
        message: expect.stringContaining("Expected: 3"),
      },
      {
        file: "src/bad.test.ts",
        testName: "divides",
        message: expect.stringContaining("division by zero"),
      },
    ]);
  });
});

describe("parseTestOutput - pytest", () => {
  it("parses counts and failures", () => {
    const parsed = parseTestOutput(PYTEST_OUTPUT);
    expect(parsed?.runner).toBe("pytest");
    expect(parsed?.passed).toBe(3);
    expect(parsed?.failed).toBe(1);
    expect(parsed?.skipped).toBe(1);
    expect(parsed?.failures).toEqual([
      {
        file: "tests/test_math.py",
        testName: "test_bad",
        message: "assert 2 == 3",
      },
    ]);
  });
});

const VITEST_FAILED = `
stdout | ok.test.ts > adds
ready

 ✓ ok.test.ts (1 test) 2ms
 ❯ bad.test.ts (2 tests | 1 failed) 6ms
   × breaks 5ms
     → expected 1 to be 2 // Object.is equality

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  bad.test.ts > breaks
AssertionError: expected 1 to be 2 // Object.is equality

 Test Files  1 failed | 1 passed (2)
      Tests  1 failed | 2 passed (3)
   Start at  09:00:45
   Duration  564ms (transform 192ms, setup 0ms, collect 149ms, tests 9ms, environment 0ms, prepare 193ms)
`;

const PYTEST_QUIET_PASSED = `
.                                                                        [100%]
1 passed in 0.00s
`;

const GO_FAILED = `
# example.com/g/nobuild [example.com/g/nobuild.test]
nobuild/x_test.go:5:28: undefined: undefinedCall
FAIL\texample.com/g/nobuild [build failed]
?   \texample.com/g/none\t[no test files]
--- FAIL: TestBad (0.00s)
    --- FAIL: TestBad/sub (0.00s)
        bad_test.go:6: want 2
FAIL
FAIL\texample.com/g/bad\t0.247s
ok  \texample.com/g/ok\t(cached)
FAIL
`;

const JEST_CONSOLE_PASSED = `
PASS ./ok.test.js
  ● Console

    console.log
      ready

      at Object.<anonymous> (ok.test.js:1:132)

    console.log
        ● not a failure

      at Object.<anonymous> (ok.test.js:1:154)

`;

const JEST_FAILED = `
FAIL ./bad.test.js (5.01 s)
  ● Console

    console.warn
      careful

      at Object.<anonymous> (bad.test.js:1:158)

  ● sum › breaks

    expect(received).toBe(expected) // Object.is equality

    Expected: 2
    Received: 1

      at Object.<anonymous> (bad.test.js:1:185)
${JEST_CONSOLE_PASSED}FAIL ./broken.test.js
  ● Test suite failed to run

    Cannot find module './missing' from 'broken.test.js'

      at Object.<anonymous> (broken.test.js:1:103)

Test Suites: 2 failed, 1 skipped, 1 passed, 3 of 4 total
Tests:       1 failed, 1 skipped, 2 passed, 4 total
Snapshots:   0 total
Time:        0.386 s, estimated 1 s
Ran all test suites.
`;

/** What pnpm -r prints for one package: every line behind its prefix, blank lines dropped. */
const inPackage = (name: string, output: string): string =>
  output.split("\n").filter((line) => line !== "").map((line) => `packages/${name} test: ${line}\n`).join("");

// Real output of test commands, cut to the lines that matter.
const RUNS: [string, string, { runner: string; passed: number; failed: number; skipped?: number; files: string[] }][] = [
  ["vitest that fails, then pytest -q that passes", `${VITEST_FAILED}${PYTEST_QUIET_PASSED}`,
    { runner: "vitest, pytest", passed: 3, failed: 1, files: ["bad.test.ts"] }],
  ["go test that fails, then pytest -q that passes", `${GO_FAILED}${PYTEST_QUIET_PASSED}`,
    { runner: "pytest, go", passed: 2, failed: 2, files: [] }],
  ["jest that passes and prints to the console", `${JEST_CONSOLE_PASSED}
Test Suites: 1 skipped, 1 passed, 1 of 2 total
Tests:       1 skipped, 1 passed, 2 total
`, { runner: "jest", passed: 1, failed: 0, skipped: 1, files: [] }],
  ["jest that fails and prints to the console", JEST_FAILED,
    { runner: "jest", passed: 2, failed: 1, skipped: 1, files: ["bad.test.js", "broken.test.js"] }],
  ["pnpm -r with vitest, jest and pytest", [
    inPackage("j", JEST_FAILED), inPackage("p", PYTEST_QUIET_PASSED), inPackage("v", VITEST_FAILED), "packages/v test: Failed\n",
  ].join(""), { runner: "jest, pytest, vitest", passed: 5, failed: 2, skipped: 1, files: ["packages/j/bad.test.js", "packages/j/broken.test.js", "packages/v/bad.test.ts"] }],
  ["vitest with an error outside its tests", `
 Test Files  1 passed (1)
      Tests  1 passed (1)
     Errors  1 error
`, { runner: "vitest", passed: 1, failed: 1, files: [] }],
  ["pytest with every kind of result", `
=========================== short test summary info ============================
FAILED test_bad.py::test_bad - assert 1 == 2
ERROR test_bad.py::test_setup - RuntimeError: no database
========== 1 failed, 1 passed, 1 skipped, 1 xfailed, 1 error in 0.04s ==========
`, { runner: "pytest", passed: 1, failed: 2, skipped: 1, files: ["test_bad.py", "test_bad.py"] }],
  ["pytest -qq, which prints no summary line", `
.F                                                                       [100%]
=========================== short test summary info ============================
FAILED test_bad.py::test_bad - assert 1 == 2
`, { runner: "pytest", passed: 0, failed: 1, files: ["test_bad.py"] }],
  ["pytest -q that skips every test", `
s                                                                        [100%]
1 skipped, 1 deselected in 0.00s
`, { runner: "pytest", passed: 0, failed: 0, skipped: 1, files: [] }],
  ["go test that passes", "?   \texample.com/g/none\t[no test files]\nok  \texample.com/g/ok\t0.568s\n",
    { runner: "go", passed: 1, failed: 0, files: [] }],
  ["go test that finds no test to run", "ok  \texample.com/g/ok\t0.237s [no tests to run]\n",
    { runner: "go", passed: 0, failed: 0, files: [] }],
  ["go test -v", `
=== RUN   TestOne
--- PASS: TestOne (0.00s)
=== RUN   TestSkip
    ok_test.go:6: later
--- SKIP: TestSkip (0.00s)
PASS
ok  \texample.com/g/ok\t0.255s
=== RUN   TestBad
=== RUN   TestBad/sub
    bad_test.go:6: want 2
--- FAIL: TestBad (0.00s)
    --- FAIL: TestBad/sub (0.00s)
=== RUN   TestFine
--- PASS: TestFine (0.00s)
FAIL
FAIL\texample.com/g/bad\t0.258s
FAIL
`, { runner: "go", passed: 2, failed: 1, skipped: 1, files: [] }],
  ["pnpm -r with one failing package", `
packages/a test$ vitest run
packages/b test$ vitest run
packages/a test:  Test Files  1 passed (1)
packages/b test:  ❯ b.test.ts (1 test | 1 failed) 9ms
packages/a test:       Tests  1 passed (1)
packages/b test: ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯
packages/b test:  FAIL  b.test.ts > bad
packages/a test:    Duration  3.47s
packages/b test: AssertionError: expected 1 to be 2 // Object.is equality
packages/b test:  Test Files  1 failed (1)
packages/b test:       Tests  1 failed (1)
packages/b test: Failed
packages/a test: Done
`, { runner: "vitest", passed: 1, failed: 1, files: ["packages/b/b.test.ts"] }],
  ["pytest with every test failing", `
=========================== short test summary info ============================
FAILED test_all_fail.py::test_a - assert 1 == 2
FAILED test_all_fail.py::test_b - assert 3 == 4
============================== 2 failed in 0.20s ===============================
`, { runner: "pytest", passed: 0, failed: 2, files: ["test_all_fail.py", "test_all_fail.py"] }],
  ["pytest with a file that cannot be imported", `
=========================== short test summary info ============================
ERROR test_broken.py
!!!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!!
=============================== 1 error in 0.51s ===============================
`, { runner: "pytest", passed: 0, failed: 1, files: ["test_broken.py"] }],
  ["pytest -q", `
.F                                                                       [100%]
FAILED test_mixed.py::test_bad - assert 1 == 2
1 failed, 1 passed in 0.94s
`, { runner: "pytest", passed: 1, failed: 1, files: ["test_mixed.py"] }],
  ["vitest with a file that cannot load", `
⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  broken.test.ts [ broken.test.ts ]
Error: Cannot find module './missing.js' imported from '/srv/repo/broken.test.ts'

 Test Files  1 failed | 1 passed (2)
      Tests  1 passed (1)
`, { runner: "vitest", passed: 1, failed: 1, files: ["broken.test.ts"] }],
  ["the last lines of that vitest run", `
 Test Files  1 failed | 1 passed (2)
      Tests  1 passed (1)
`, { runner: "vitest", passed: 1, failed: 1, files: [] }],
  ["jest with a suite that cannot run", `
FAIL  src/broken.test.ts
  ● Test suite failed to run
    Cannot find module './missing'

Test Suites: 1 failed, 1 passed, 2 total
Tests:       3 passed, 3 total
`, { runner: "jest", passed: 3, failed: 1, files: ["src/broken.test.ts"] }],
  ["colored vitest output", `
 \u001b[31mFAIL\u001b[39m  src/bad.test.ts > adds
\u001b[2m Test Files \u001b[22m \u001b[1m\u001b[31m1 failed\u001b[39m\u001b[22m\u001b[90m (1)\u001b[39m
\u001b[2m      Tests \u001b[22m \u001b[1m\u001b[31m1 failed\u001b[39m\u001b[22m\u001b[2m | \u001b[22m\u001b[1m\u001b[32m2 passed\u001b[39m\u001b[22m\u001b[90m (3)\u001b[39m
`, { runner: "vitest", passed: 2, failed: 1, files: ["src/bad.test.ts"] }],
  ["pytest -qq that fails, then pytest -q that passes", `
F                                                                        [100%]
=========================== short test summary info ============================
FAILED tests/test_a.py::test_bad - assert 1 == 2
${PYTEST_QUIET_PASSED}`, { runner: "pytest", passed: 1, failed: 1, files: ["tests/test_a.py"] }],
  ["pytest -qq that fails, then pytest -q that fails too", `
=========================== short test summary info ============================
FAILED tests/test_a.py::test_bad - assert 1 == 2
.F                                                                       [100%]
=========================== short test summary info ============================
FAILED tests/test_b.py::test_worse - assert 3 == 4
1 failed, 1 passed in 0.05s
`, { runner: "pytest", passed: 1, failed: 2, files: ["tests/test_a.py", "tests/test_b.py"] }],
  ["jest that is killed before its totals, then jest that passes", `
FAIL ./bad.test.js
  ● sum › breaks

    expect(received).toBe(expected) // Object.is equality

PASS ./ok.test.js

Test Suites: 1 passed, 1 total
Tests:       1 passed, 1 total
`, { runner: "jest", passed: 1, failed: 1, files: ["bad.test.js"] }],
  ["vitest that is killed before its totals, then vitest that passes", `${VITEST_OUTPUT.slice(0, VITEST_OUTPUT.indexOf(" Test Files"))}
 RUN  v3.0.5 /srv/repo/rate-limit
${VITEST_ALL_GREEN}`, { runner: "vitest", passed: 4, failed: 1, files: ["src/bad.test.ts"] }],
  ["vitest that passes and prints what looks like a failure", `
stdout | ok.test.ts > prints
FAIL  a.test.ts > printed by the test

 Test Files  1 passed (1)
      Tests  1 passed (1)
`, { runner: "vitest", passed: 1, failed: 0, files: [] }],
  ["a go test binary that fails, then go test that passes", "--- FAIL: TestBad (0.00s)\n    bad_test.go:6: want 2\nFAIL\nok  \texample.com/g/ok\t0.568s\n",
    { runner: "go", passed: 1, failed: 1, files: [] }],
  ["pnpm -r where one package prints no totals", [
    inPackage("p", "=========================== short test summary info ============================\nFAILED test_a.py::test_bad - assert 1 == 2\n"), inPackage("v", VITEST_ALL_GREEN),
  ].join(""), { runner: "pytest, vitest", passed: 4, failed: 1, files: ["packages/p/test_a.py"] }],
  ["two vitest runs in one command", `${VITEST_OUTPUT}${VITEST_ALL_GREEN}`, { runner: "vitest", passed: 6, failed: 1, files: ["src/bad.test.ts"] }],
];

describe("parseTestOutput - recorded runs", () => {
  it.each(RUNS)("%s", (_name, output, expected) => {
    const { failures, ...counts } = parseTestOutput(output)!;
    expect({ ...counts, files: failures.map((failure) => failure.file) }).toEqual({ skipped: 0, ...expected });
  });

  it("does not take prose that mentions tests for a run", () => {
    expect(parseTestOutput("Tests are run with pnpm test.\nTests: see docs.\nTest Files live next to the source.\nok 1 - tap\n")).toBeNull();
  });
});

describe("parseTestOutput - long output", () => {
  const failures = Array.from({ length: 20_000 }, (_, index) => ` FAIL  a.test.ts > case ${index}\nAssertionError: expected ${index} to be 0\n\n`).join("");
  it.each([
    ["20,000 failures", `⎯⎯ Failed Tests 20000 ⎯⎯\n\n${failures}      Tests  20000 failed (20000)\n`, 20_000],
    ["20,000 blank lines", `${"\n".repeat(20_000)}      Tests  1 failed (1)\n`, 0],
  ])("reads %s in time that grows with its length", (_name, output, named) => {
    const start = performance.now();
    expect(parseTestOutput(output)?.failures).toHaveLength(named);
    // About 0.1 s. It took more than 2 s while every failure, or every blank line, was searched for from the start.
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

describe("parseTestOutput - forced runner", () => {
  it("uses the forced runner parser", () => {
    const parsed = parseTestOutput("Tests:       0 failed, 1 passed, 0 total", "jest");
    expect(parsed?.runner).toBe("jest");
    expect(parsed?.passed).toBe(1);
  });
});

describe("createTestCollector", () => {
  it("emits a test_result fact", () => {
    const collector = createTestCollector("/repo", {
      repoId: "repo-1",
      sessionId: "sess-1",
      now: () => "2026-01-01T00:00:00.000Z",
    });
    const fact = collector.collect(JEST_OUTPUT, "pnpm test");
    expect(fact).toMatchObject({
      type: "test_result",
      repoId: "repo-1",
      sessionId: "sess-1",
      runner: "jest",
      command: "pnpm test",
      passed: 3,
      failed: 2,
      skipped: 1,
    });
    expect(collector.facts).toHaveLength(1);
  });

  it("stamps the agent call id as sourceCallId", () => {
    const collector = createTestCollector("/repo", {
      repoId: "repo-1",
      sessionId: "sess-1",
      now: () => "2026-01-01T00:00:00.000Z",
    });
    const fact = collector.collect(VITEST_OUTPUT, "pnpm test", undefined, "turn_a:item_7");
    expect(fact).toMatchObject({
      type: "test_result",
      runner: "vitest",
      failed: 1,
      sourceCallId: "turn_a:item_7",
    });
    const plain = collector.collect(VITEST_OUTPUT, "pnpm test");
    expect("sourceCallId" in plain!).toBe(false);
  });

  it.each([
    ["jest", "FAIL tests/a.test.ts\n  ● broken\n\n    password: |\n      Zx9mQ7planted\n\n    expected 1\n\nTests:       2 failed, 2 total\n"],
    ["vitest", " FAIL  tests/a.test.ts > broken\n password: |\n   Zx9mQ7planted\n expected 1\n\n      Tests  2 failed (2)\n"],
    ["vitest", [" FAIL  a.test.ts > broken", " password: |", "   Zx9mQ7planted", " expected 1", "", "      Tests  2 failed (2)", ""].map((line) => `tests test: ${line}`).join("\n")],
  ])("takes failure messages from output that was redacted as a whole, and the counts from the raw one (%s)", (runner, output) => {
    const collector = createTestCollector("/repo", { repoId: "repo-1", sessionId: "sess-1" });
    const fact = collector.collect(output, "pnpm test");
    expect(fact).toMatchObject({ runner, failed: 2, failures: [{ file: "tests/a.test.ts", testName: "broken" }] });
    expect(JSON.stringify(fact)).not.toContain("Zx9mQ7planted");
    expect(JSON.stringify(fact)).toContain("expected 1");
  });

  it("records a test command that failed without a result as a run that reported no test", () => {
    const collector = createTestCollector("/repo", { repoId: "repo-1", sessionId: "sess-1", isTestCommand: (command) => command === "pnpm test" });
    const broken = "failed to load config from /repo/vitest.config.ts\n";
    const none = { type: "test_result", passed: 0, failed: 0, skipped: 0, failures: [] };
    expect(collector.collect(broken, "pnpm test", undefined, "c1", 1)).toMatchObject({ ...none, runner: "unknown", exitCode: 1, sourceCallId: "c1" });
    expect(collector.collect("", "pnpm test", undefined, "c2", -1, true)).toMatchObject({ ...none, commandFailed: true });
    // A command is known as a test command once it gave a result, and its runner with it.
    expect(collector.collect(broken, "make check", undefined, "c3", 2)).toBeNull();
    collector.collect(VITEST_ALL_GREEN, "make check", undefined, "c4", 0);
    expect(collector.collect(broken, "make check", undefined, "c5", 2)).toMatchObject({ ...none, runner: "vitest", exitCode: 2 });
    // Without a failure there is nothing to report.
    expect(collector.collect(broken, "pnpm test", undefined, "c6", 0)).toBeNull();
    expect(collector.collect(broken, "pnpm test", undefined, "c7", -1)).toBeNull();
  });

  it("does not emit for unparseable output", () => {
    const collector = createTestCollector("/repo", {
      repoId: "repo-1",
      sessionId: "sess-1",
    });
    expect(collector.collect("random text", "pnpm test")).toBeNull();
    expect(collector.facts).toHaveLength(0);
  });
});
