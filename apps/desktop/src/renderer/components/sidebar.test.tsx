// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { relativeAge } from "./relative-time.js";
import { RecentRepos } from "./RecentRepos.js";
import { SessionSwitcher } from "./SessionSwitcher.js";
import type { RepoOpenedPayload } from "../payload-types.js";
import { installFakeBridge, type FakeBridge } from "../test-support/fake-bridge.js";

const REPO: RepoOpenedPayload = { repoId: "r1", path: "/work/acme-web", gitRoot: "/work/acme-web", branch: "main", baseCommit: "abc" };
let bridge: FakeBridge;

beforeEach(() => {
  bridge = installFakeBridge();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("sidebar rows (console-main mockup)", () => {
  it("tints only the open repository and renders names through displayUntrusted", async () => {
    vi.mocked(bridge.api.repo.listRecent).mockResolvedValue([
      { repoId: "r1", path: "/work/acme-web", name: "acme-web", branch: "main", lastOpenedAt: "2026-10-02T10:00:00.000Z" },
      { repoId: "r2", path: "/work/bill", name: "bill‮ing", branch: "main", lastOpenedAt: "2026-10-01T10:00:00.000Z" },
    ]);
    render(<RecentRepos selectedRepoId="r1" onSelect={() => undefined} />);
    const open = await screen.findByRole("button", { name: /acme-web/ });
    expect(open.className).toContain("on");
    const other = screen.getByRole("button", { name: /bill/ });
    expect(other.className).not.toContain("on");
    expect(other.textContent).toBe("bill⟨U+202E⟩ing");
  });

  it("lists sessions with a state icon, a relative age and a tinted active row", async () => {
    const now = Date.now();
    const ago = (ms: number): string => new Date(now - ms).toISOString();
    vi.mocked(bridge.api.repo.listSessions).mockResolvedValue([
      { sessionId: "s1", repoId: "r1", prompt: "Google OAuth login", state: "running", startedAt: ago(10_000) },
      { sessionId: "s2", repoId: "r1", prompt: "Rate limit the API", state: "completed", startedAt: ago(2 * 3_600_000) },
    ]);
    render(
      <SessionSwitcher
        repo={REPO}
        sessionState={{ sessionId: "s1", state: "running", prompt: "Google OAuth login", changeUnitCount: 0, decisionCount: 0, ts: ago(0) }}
        onNewTask={() => undefined}
      />,
    );
    const active = await screen.findByRole("button", { name: /Google OAuth login/ });
    await waitFor(() => expect(active.textContent).toContain("now"));
    expect(active.className).toContain("on");
    expect(active.querySelector("svg")).not.toBeNull();
    const done = screen.getByRole("button", { name: /Rate limit the API/ });
    expect(done.className).not.toContain("on");
    expect(done.textContent).toContain("2 h");
  });

  it("renders the repo path tooltip through displayUntrusted", async () => {
    vi.mocked(bridge.api.repo.listRecent).mockResolvedValue([
      { repoId: "r2", path: "/work/bill\u202Eing", name: "billing", branch: "main", lastOpenedAt: "2026-10-01T10:00:00.000Z" },
    ]);
    render(<RecentRepos selectedRepoId={null} onSelect={() => undefined} />);
    const row = await screen.findByRole("button", { name: /billing/ });
    expect(row.getAttribute("title")).toBe("/work/bill⟨U+202E⟩ing");
  });

  it("refreshes session ages on a timer without a new session state", async () => {
    // Only Date and intervals are fake, so testing-library's findBy* polling still runs.
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const start = Date.parse("2026-10-02T12:00:00.000Z");
    vi.setSystemTime(start + 50_000);
    vi.mocked(bridge.api.repo.listSessions).mockResolvedValue([
      { sessionId: "s1", repoId: "r1", prompt: "Google OAuth login", state: "completed", startedAt: new Date(start).toISOString() },
    ]);
    render(<SessionSwitcher repo={REPO} sessionState={null} onNewTask={() => undefined} />);
    const row = await screen.findByRole("button", { name: /Google OAuth login/ });
    expect(row.querySelector(".side-meta")?.textContent).toBe("now");
    act(() => vi.advanceTimersByTime(60_000));
    expect(row.querySelector(".side-meta")?.textContent).toBe("1 m");
    expect(bridge.api.repo.listSessions).toHaveBeenCalledTimes(1);
  });

  it("offers New task above the sessions and shows a task's first line", async () => {
    vi.mocked(bridge.api.repo.listSessions).mockResolvedValue([
      { sessionId: "s1", repoId: "r1", prompt: "Add rate limiting\nthen verify the API", state: "completed", startedAt: "2026-10-02T10:00:00.000Z" },
    ]);
    const onNewTask = vi.fn();
    const draft = { sessionId: "s_draft", state: "starting" as const, prompt: "", changeUnitCount: 0, decisionCount: 0, ts: "2026-10-02T12:00:00.000Z" };
    const { rerender } = render(<SessionSwitcher repo={REPO} sessionState={null} onNewTask={onNewTask} />);
    const row = await screen.findByRole("button", { name: /Add rate limiting/ });
    expect(row.querySelector(".side-label")?.textContent).toBe("Add rate limiting …");

    const add = screen.getByRole("button", { name: "New task" });
    expect(add.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(add);
    expect(onNewTask).toHaveBeenCalledTimes(1);

    // The task box is the draft session: the button is lit while it is shown.
    rerender(<SessionSwitcher repo={REPO} sessionState={draft} onNewTask={onNewTask} />);
    expect(screen.getByRole("button", { name: "New task" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("formats ages", () => {
    const base = Date.parse("2026-10-02T12:00:00.000Z");
    expect(["2026-10-02T11:59:40.000Z", "2026-10-02T11:55:00.000Z", "2026-10-02T10:00:00.000Z", "2026-09-30T12:00:00.000Z"].map((iso) => relativeAge(iso, base))).toEqual(["now", "5 m", "2 h", "2 d"]);
  });
});
