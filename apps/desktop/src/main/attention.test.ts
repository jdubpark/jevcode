import { MainToRendererChannels } from "@jevcode/contracts";
import type { Decision } from "@jevcode/contracts";
import { describe, expect, it } from "vitest";

import { createAttention } from "./attention.js";
import type { AttentionNote } from "./attention.js";

function decision(id: string, title: string): Decision {
  return {
    id,
    sessionId: "sess_a",
    title,
    context: "",
    severity: "required",
    options: [{ id: "yes", label: "Yes", description: "" }],
    affectedChangeUnits: [],
    evidence: [],
    status: "open",
  };
}

function setup(focused = false) {
  const notes: AttentionNote[] = [];
  const badges: number[] = [];
  const world = { focused, open: 0 };
  const observe = createAttention({
    windowFocused: () => world.focused,
    openDecisions: () => world.open,
    taskOf: () => "add rate limiting\nand keep the old endpoint",
    notify: (note) => notes.push(note),
    setBadge: (count) => badges.push(count),
  });
  return { notes, badges, world, observe };
}

describe("attention outside the window", () => {
  it("notifies once for a decision and keeps the badge until it is answered, whatever the focus", () => {
    const { notes, badges, world, observe } = setup();
    world.open = 1;
    observe(MainToRendererChannels.decisionOpen, { sessionId: "sess_a", decision: decision("dec_1", "Fail open when Redis is down?") });
    observe(MainToRendererChannels.agentState, { sessionId: "sess_a", state: "waiting_decision" });
    expect(notes).toEqual([{ title: "Decision needed", body: "Fail open when Redis is down?", sessionId: "sess_a" }]);
    expect(badges).toEqual([1]);

    // Looking at the window does not answer the decision.
    world.focused = true;
    observe(MainToRendererChannels.agentState, { sessionId: "sess_a", state: "waiting_decision" });
    expect(badges).toEqual([1]);

    world.open = 0;
    observe(MainToRendererChannels.decisionResolved, {
      sessionId: "sess_a",
      decisionId: "dec_1",
      answer: { decisionId: "dec_1", decision: { decision: "yes" }, evidence: [], instruction: "yes" },
    });
    expect(badges).toEqual([1, 0]);
  });

  it("notifies once when a session finishes or fails, with the first line of its task", () => {
    const { notes, observe } = setup();
    observe(MainToRendererChannels.agentState, { sessionId: "sess_a", state: "running" });
    observe(MainToRendererChannels.agentState, { sessionId: "sess_a", state: "completed" });
    observe(MainToRendererChannels.agentState, { sessionId: "sess_a", state: "completed" });
    observe(MainToRendererChannels.agentState, { sessionId: "sess_a", state: "running" });
    observe(MainToRendererChannels.agentState, { sessionId: "sess_a", state: "failed" });
    expect(notes).toEqual([
      { title: "Task finished", body: "add rate limiting", sessionId: "sess_a" },
      { title: "Task failed", body: "add rate limiting", sessionId: "sess_a" },
    ]);
  });

  it("stays quiet while the main window is focused, and still counts the badge", () => {
    const { notes, badges, world, observe } = setup(true);
    world.open = 1;
    observe(MainToRendererChannels.decisionOpen, { sessionId: "sess_a", decision: decision("dec_1", "Fail open?") });
    observe(MainToRendererChannels.agentState, { sessionId: "sess_a", state: "completed" });
    expect(notes).toEqual([]);
    expect(badges).toEqual([1]);
  });

  it("redacts a secret and shows hidden characters in the decision title", () => {
    const { notes, observe } = setup();
    observe(MainToRendererChannels.decisionOpen, {
      sessionId: "sess_a",
      decision: decision("dec_1", "Use sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 \u202Eas key?"),
    });
    expect(notes[0]?.body).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(notes[0]?.body).not.toContain("\u202E");
  });
});
