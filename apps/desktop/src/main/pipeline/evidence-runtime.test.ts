import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  gitBaseline: vi.fn(async () => {}),
  gitCollect: vi.fn(),
  revertCheck: vi.fn(),
  watcherStart: vi.fn(),
  watcherStop: vi.fn(),
  commandObserve: vi.fn(),
  testCollect: vi.fn(() => null),
}));

vi.mock("@jevcode/evidence-engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@jevcode/evidence-engine")>();
  return {
    ...actual,
    createTestCollector: vi.fn(() => ({
      sink: { push: () => {} },
      facts: [],
      collect: mocks.testCollect,
    })),
    createGitCollector: vi.fn(() => ({ baseline: mocks.gitBaseline, collect: mocks.gitCollect })),
    createRevertDetector: vi.fn(() => ({
      check: mocks.revertCheck,
      observeReset: vi.fn(),
    })),
    createFileWatcher: vi.fn(() => ({
      start: mocks.watcherStart,
      stop: mocks.watcherStop,
    })),
    createCommandCollector: vi.fn(() => ({ observe: mocks.commandObserve })),
    runGit: vi.fn(async () => "head\n"),
  };
});

import type { EvidenceFact } from "@jevcode/contracts";
import {
  createGitCollector,
  createRevertDetector,
  createTestCollector,
  type FactSink,
} from "@jevcode/evidence-engine";

import { createEvidenceSession, isEBADF } from "./evidence-runtime.js";
import { prepareDiffForStorage } from "./redactor.js";

function makeSession(log?: (message: string) => void) {
  return createEvidenceSession({
    repoId: "repo-1",
    sessionId: "sess-1",
    repoPath: "/tmp/jevcode-evidence-test",
    sink: { push: () => {} },
    log,
  });
}

function ebadfError(): Error {
  return Object.assign(new Error("spawn EBADF"), { code: "EBADF" });
}

describe("createEvidenceSession", () => {
  it("hoists one TestCollector per evidence session", () => {
    const createTestCollectorMock = vi.mocked(createTestCollector);
    const session = makeSession();
    session.observeTestOutput("pnpm test", "Tests  1 passed (1)\n");
    session.observeTestOutput("pnpm test", "Tests  2 passed (2)\n");
    expect(createTestCollectorMock).toHaveBeenCalledTimes(1);
  });

  describe("fact delivery", () => {
    const hunk: EvidenceFact = {
      type: "git_hunk",
      repoId: "repo-1",
      sessionId: "sess-1",
      file: "src/app.ts",
      added: 1,
      removed: 0,
      isFormattingOnly: false,
      isConfigOnly: false,
      isLockfile: false,
      ts: "2026-09-28T10:00:00.000Z",
    };
    const revert: EvidenceFact = {
      type: "revert_detected",
      repoId: "repo-1",
      sessionId: "sess-1",
      files: ["src/app.ts"],
      ts: "2026-09-28T10:00:05.000Z",
    };

    beforeEach(() => {
      vi.useFakeTimers();
      mocks.gitBaseline.mockReset();
      mocks.gitCollect.mockReset();
      mocks.revertCheck.mockReset();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("gives the git collector the desktop diff policy", async () => {
      const session = makeSession();
      await session.begin();
      await session.stop();
      const options = vi.mocked(createGitCollector).mock.calls.at(-1)?.[1];
      // Checked first: before redactor.ts exports it, both sides are undefined.
      expect(prepareDiffForStorage).toBeTypeOf("function");
      expect(options?.prepareDiff).toBe(prepareDiffForStorage);
    });

    it("delivers each collected git and revert fact to onFact once", async () => {
      const onFact = vi.fn();
      const session = createEvidenceSession({
        repoId: "repo-1",
        sessionId: "sess-1",
        repoPath: "/tmp/jevcode-evidence-test",
        sink: { push: () => {} },
        onFact,
        log: () => {},
      });
      // The first check only notes where the reflog stands.
      mocks.revertCheck.mockResolvedValueOnce([]);
      await session.begin();
      // Like the real collectors: push into the injected sink, then return.
      const gitSink = vi.mocked(createGitCollector).mock.calls.at(-1)?.[1]?.sink as FactSink;
      const revertSink = vi.mocked(createRevertDetector).mock.calls.at(-1)?.[1]?.sink as FactSink;
      mocks.gitCollect.mockImplementationOnce(async () => {
        gitSink.push(hunk);
        return [hunk];
      });
      mocks.gitCollect.mockResolvedValue([]);
      mocks.revertCheck.mockImplementationOnce(async () => {
        revertSink.push(revert);
        return [revert];
      });
      mocks.revertCheck.mockResolvedValue([]);

      await vi.advanceTimersByTimeAsync(5000);

      expect(onFact.mock.calls.map(([fact]) => (fact as EvidenceFact).type)).toEqual([
        "git_hunk",
        "revert_detected",
      ]);
      await session.stop();
    });
  });

  describe("git poll failures", () => {
    let unhandled: unknown[];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };

    beforeEach(() => {
      unhandled = [];
      process.on("unhandledRejection", onUnhandled);
      vi.useFakeTimers();
      mocks.gitBaseline.mockReset();
      mocks.gitCollect.mockReset();
      mocks.revertCheck.mockReset();
      mocks.watcherStart.mockReset();
      mocks.watcherStop.mockReset();
    });

    afterEach(() => {
      vi.useRealTimers();
      process.removeListener("unhandledRejection", onUnhandled);
    });

    it("reads the baseline again when the first read fails, before the turn starts", async () => {
      mocks.gitBaseline.mockRejectedValueOnce(ebadfError());
      mocks.gitCollect.mockResolvedValue([]);
      mocks.revertCheck.mockResolvedValue([]);
      const logs: string[] = [];
      const session = makeSession((message) => logs.push(message));

      const beginning = session.begin();
      await vi.advanceTimersByTimeAsync(300);
      await expect(beginning).resolves.toBe(true);
      expect(mocks.gitBaseline).toHaveBeenCalledTimes(2);
      expect(mocks.gitCollect).not.toHaveBeenCalled();
      expect(mocks.watcherStart).toHaveBeenCalledTimes(1);
      expect(logs).toEqual([expect.stringContaining("spawn EBADF")]);
      expect(unhandled).toEqual([]);
      await session.stop();
    });

    it.each([
      ["fails", () => Promise.reject(ebadfError())],
      ["hangs", () => new Promise<void>(() => {})],
    ])("takes no later read as the baseline when every read before the turn %s", async (_how, baseline) => {
      mocks.gitBaseline.mockImplementation(baseline);
      mocks.gitCollect.mockResolvedValue([]);
      mocks.revertCheck.mockResolvedValue([]);
      const session = makeSession(() => {});

      const beginning = session.begin();
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(beginning).resolves.toBe(false);
      const reads = mocks.gitBaseline.mock.calls.length;
      expect(mocks.gitCollect).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(mocks.gitBaseline).toHaveBeenCalledTimes(reads);
      await session.stop();
    });

    it("lets a second call for the same turn wait for the same baseline", async () => {
      let release: () => void = () => {};
      mocks.gitBaseline.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
      mocks.revertCheck.mockResolvedValue([]);
      const session = makeSession();
      const order: string[] = [];
      const calls = [session.begin(), session.begin()].map((call) => call.then(() => order.push("begun")));
      await vi.advanceTimersByTimeAsync(1000);
      expect(order).toEqual([]);
      release();
      await Promise.all(calls);
      expect(mocks.gitBaseline).toHaveBeenCalledTimes(1);
      await session.stop();
    });

    it("catches poll rejections and rate-limits warnings to every 10th failure", async () => {
      mocks.gitBaseline.mockResolvedValue(undefined);
      mocks.gitCollect.mockRejectedValue(ebadfError());
      mocks.revertCheck.mockResolvedValue([]);
      const logs: string[] = [];
      const session = makeSession((message) => logs.push(message));

      await session.begin();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(logs).toEqual([expect.stringContaining("git collect")]);

      await vi.advanceTimersByTimeAsync(40_000);
      expect(logs).toHaveLength(2);
      expect(logs[1]).toContain("10 consecutive");
      expect(unhandled).toEqual([]);
      await session.stop();
    });

    it("recovers the failure counter once a poll succeeds", async () => {
      mocks.gitBaseline.mockResolvedValue(undefined);
      mocks.gitCollect.mockRejectedValueOnce(ebadfError());
      mocks.gitCollect.mockResolvedValue([]);
      mocks.revertCheck.mockResolvedValue([]);
      const logs: string[] = [];
      const session = makeSession((message) => logs.push(message));

      await session.begin();
      await vi.advanceTimersByTimeAsync(5000);
      expect(logs).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(50_000);
      expect(logs).toHaveLength(1);
      expect(unhandled).toEqual([]);
      await session.stop();
    });

    it("stops polling after stop()", async () => {
      mocks.gitCollect.mockResolvedValue([]);
      mocks.revertCheck.mockResolvedValue([]);
      const session = makeSession();

      await session.begin();
      await session.stop();
      const calls = mocks.gitCollect.mock.calls.length;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(mocks.gitCollect.mock.calls.length).toBe(calls);
      expect(mocks.watcherStop).toHaveBeenCalledTimes(1);
    });

    it("polls again when the next turn begins after stop()", async () => {
      mocks.gitCollect.mockResolvedValue([]);
      mocks.revertCheck.mockResolvedValue([]);
      const session = makeSession();

      await session.begin();
      await session.stop();
      await session.begin();
      const calls = mocks.gitCollect.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5000);
      expect(mocks.gitCollect.mock.calls.length).toBe(calls + 1);
      expect(mocks.watcherStart).toHaveBeenCalledTimes(2);
      await session.stop();
    });

    it("starts no second pass while one is still running", async () => {
      mocks.revertCheck.mockResolvedValue([]);
      const session = makeSession();
      await session.begin();
      let release: (facts: EvidenceFact[]) => void = () => {};
      mocks.gitCollect.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
      mocks.gitCollect.mockResolvedValue([]);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(mocks.gitCollect).toHaveBeenCalledTimes(1);
      release([]);
      await vi.advanceTimersByTimeAsync(5000);
      expect(mocks.gitCollect).toHaveBeenCalledTimes(2);
      await session.stop();
    });

    it("starts no watcher or poll when stopped during the first pass", async () => {
      let release: () => void = () => {};
      mocks.gitBaseline.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
      mocks.gitCollect.mockResolvedValue([]);
      mocks.revertCheck.mockResolvedValue([]);
      const session = makeSession();

      const starting = session.begin();
      await session.stop();
      release();
      await starting;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(mocks.watcherStart).not.toHaveBeenCalled();
      expect(mocks.gitCollect).not.toHaveBeenCalled();
    });
  });
});

describe("isEBADF", () => {
  it("matches errno-style spawn errors by code", () => {
    expect(isEBADF(Object.assign(new Error("spawn EBADF"), { code: "EBADF" }))).toBe(true);
  });

  it("matches by message when the code is missing", () => {
    expect(isEBADF(new Error("spawn EBADF"))).toBe(true);
  });

  it("rejects unrelated errors", () => {
    expect(isEBADF(new Error("Command failed: git status"))).toBe(false);
    expect(isEBADF("nope")).toBe(false);
  });
});
