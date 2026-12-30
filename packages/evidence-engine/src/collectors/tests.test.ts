import { describe, expect, it } from "vitest";

import {
  createTestCollector,
  detectTestRunner,
  parseTestOutput,
} from "./tests.js";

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

describe("detectTestRunner", () => {
  it("detects vitest", () => {
    expect(detectTestRunner(VITEST_OUTPUT)).toBe("vitest");
  });
  it("detects jest", () => {
    expect(detectTestRunner(JEST_OUTPUT)).toBe("jest");
  });
  it("detects pytest", () => {
    expect(detectTestRunner(PYTEST_OUTPUT)).toBe("pytest");
  });
  it("returns null for unrelated text", () => {
    expect(detectTestRunner("some random build output")).toBeNull();
  });
});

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

// Real output of failing runs, cut to the lines that matter.
const FAILING_RUNS: [string, string, { runner: string; passed: number; failed: number; files: string[] }][] = [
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
  ["two vitest runs in one command", `${VITEST_OUTPUT}${VITEST_ALL_GREEN}`, { runner: "vitest", passed: 6, failed: 1, files: ["src/bad.test.ts"] }],
];

describe("parseTestOutput - failing runs", () => {
  it.each(FAILING_RUNS)("%s", (_name, output, expected) => {
    const { failures, ...counts } = parseTestOutput(output)!;
    expect({ ...counts, files: failures.map((failure) => failure.file) }).toEqual({ skipped: 0, ...expected });
  });

  it("does not take prose that mentions tests for a run", () => {
    expect(parseTestOutput("Tests are run with pnpm test.\nTest Files live next to the source.\n")).toBeNull();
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

  it("does not emit for unparseable output", () => {
    const collector = createTestCollector("/repo", {
      repoId: "repo-1",
      sessionId: "sess-1",
    });
    expect(collector.collect("random text", "pnpm test")).toBeNull();
    expect(collector.facts).toHaveLength(0);
  });
});
