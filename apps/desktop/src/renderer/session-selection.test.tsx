// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "./App.js";
import { installFakeBridge } from "./test-support/fake-bridge.js";

const REPO = { repoId: "repo_a", path: "/a", gitRoot: "/a", branch: "main", baseCommit: "abc123" };

const stateOf = (sessionId: string, prompt: string, state: string) => ({
  sessionId,
  state,
  prompt,
  changeUnitCount: 0,
  decisionCount: 0,
  ts: "2026-12-30T00:00:00.000Z",
});

let bridge: ReturnType<typeof installFakeBridge>;
beforeEach(() => {
  bridge = installFakeBridge();
});
afterEach(cleanup);

describe("the session on screen", () => {
  it("shows the instructions that come with its selection, and follows them", async () => {
    const instruction = { id: "i1", mode: "queue" as const, text: "also add tests", createdAt: "2026-12-30T00:00:00.000Z" };
    render(<App />);
    act(() => {
      bridge.emit("repo:opened", REPO);
      bridge.emit("session:selected", {
        ...stateOf("sess_old", "Google login", "failed"),
        resumable: false,
        pending: [{ ...instruction, mayHaveRun: true }],
      });
    });
    expect((await screen.findByRole("list", { name: "Instructions to check" })).textContent).toContain("also add tests");

    // A later state keeps them, and another session's inbox does not replace them.
    act(() => {
      bridge.emit("session:state", { ...stateOf("sess_old", "Google login", "failed"), resumable: false });
      bridge.emitInstructionState({ sessionId: "sess_busy", pending: [] });
    });
    expect(screen.getByRole("list", { name: "Instructions to check" })).toBeTruthy();
    act(() => bridge.emitInstructionState({ sessionId: "sess_old", pending: [] }));
    expect(screen.queryByRole("list", { name: "Instructions to check" })).toBeNull();
  });

  it("stays the chosen draft, with its text, while another session's state changes, and starts that draft", async () => {
    render(<App />);
    act(() => {
      bridge.emit("repo:opened", REPO);
      bridge.emit("session:selected", { ...stateOf("sess_draft", "", "starting"), pending: [] });
      bridge.emit("session:state", stateOf("sess_draft", "", "starting"));
    });
    const box = await screen.findByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(box, { target: { value: "add rate limiting" } });
    const listed = vi.mocked(bridge.api.repo.listSessions).mock.calls.length;

    act(() => bridge.emit("session:state", stateOf("sess_busy", "Google login", "completed")));

    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("add rate limiting");
    // The sidebar still learns that the other session changed.
    await waitFor(() => expect(vi.mocked(bridge.api.repo.listSessions).mock.calls.length).toBeGreaterThan(listed));

    fireEvent.click(screen.getByRole("button", { name: "Start task" }));
    await waitFor(() => expect(bridge.api.session.start).toHaveBeenCalledWith("repo_a", "sess_draft", "add rate limiting"));
  });
});
