import { describe, expect, it } from "vitest";

import { runsFailedTest } from "./validation.js";

describe("runsFailedTest", () => {
  it.each([
    ["pytest", "pytest tests/test_a.py", "tests/test_a.py"],
    ["pytest", "python -m pytest -q ./tests/test_a.py", "tests/test_a.py"],
    ["pytest", "pytest tests/test_a.py::test_bad", "tests/test_a.py"],
    ["pytest", "cd tests && pytest test_a.py | tail -5", "tests/test_a.py"],
    ["pnpm install && pnpm test", "/bin/zsh -lc 'pnpm test -- src/a.test.ts'", "src/a.test.ts"],
    ["cd packages/a && pnpm test", "pnpm -C packages/a exec vitest run src/a.test.ts", "src/a.test.ts"],
    ["pnpm --filter @x/a test", "pnpm --filter=@x/a exec vitest run src/a.test.ts", "src/a.test.ts"],
    ["pnpm -r test", "cd packages/a && npx vitest run src/a.test.ts", "packages/a/src/a.test.ts"],
  ])("%s, then %s", (failedIn, passing, file) => {
    expect(runsFailedTest(passing, { file, testName: "test_bad" }, failedIn)).toBe(true);
  });

  it.each([
    ["another file", "pytest", "pytest tests/test_b.py", "tests/test_a.py"],
    ["another test of the file", "pytest", "pytest tests/test_a.py::test_good", "tests/test_a.py"],
    ["some tests of the file", "pytest", "pytest tests/test_a.py -k good", "tests/test_a.py"],
    ["some tests of the file", "pnpm test", "vitest run src/a.test.ts -t good", "src/a.test.ts"],
    ["the same file name in another package", "pnpm --filter @x/a test", "pnpm --filter @x/b exec vitest run src/a.test.ts", "src/a.test.ts"],
    ["the same file name in another folder", "cd a && pytest", "cd b && pytest test_a.py", "test_a.py"],
    ["a file of an unclear folder", "pnpm --filter a test && pnpm --filter b test", "vitest run src/a.test.ts", "src/a.test.ts"],
    ["a command that runs no test", "pytest", "pytest tests/test_b.py && cat tests/test_a.py", "tests/test_a.py"],
  ])("does not take %s for the failed test", (_case, failedIn, passing, file) => {
    expect(runsFailedTest(passing, { file, testName: "test_bad" }, failedIn)).toBe(false);
  });
});
