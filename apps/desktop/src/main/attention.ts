import { MainToRendererChannels } from "@jevcode/contracts";
import { displayUntrusted } from "@jevcode/trace-viewer/model";

import type { FromMainChannelName, FromMainPayload } from "../shared/ipc-registry.js";
import { redactText } from "./pipeline/redactor.js";

/** One system notification. A click on it shows `sessionId` in the main window. */
export interface AttentionNote {
  title: string;
  body: string;
  sessionId: string;
}

export interface AttentionDeps {
  /** Whether the person is looking at the main window. A focused window already shows what a notification would say. */
  windowFocused(): boolean;
  /** The open decisions of the sessions whose agents can still take an answer. */
  openDecisions(): number;
  /** The session's task, for the body of a finished or failed notification. */
  taskOf(sessionId: string): string;
  notify(note: AttentionNote): void;
  setBadge(count: number): void;
}

/** The longest notification body, in characters. The system cuts longer text at a place of its own choosing. */
const BODY_MAX = 120;

/**
 * Agent-written or task text for a notification: its first line, with secrets redacted and hidden characters shown
 * as tokens, since the system shows it outside the app.
 */
function noteBody(text: string): string {
  const trimmed = text.trim();
  const lineEnd = trimmed.search(/\r?\n/);
  const firstLine = lineEnd === -1 ? trimmed : trimmed.slice(0, lineEnd);
  const safe = displayUntrusted(redactText(firstLine).text);
  return safe.length > BODY_MAX ? `${safe.slice(0, BODY_MAX - 1)}…` : safe;
}

/**
 * Tells the person, outside the window, when an agent needs a decision or has ended. It watches the pushes main
 * already sends to the window: a decision that opens, or a session that turns completed or failed, raises one
 * notification when the main window is not focused. The app badge is the number of open decisions and drops only
 * when they are answered or their session is closed, never because the window was looked at.
 */
export function createAttention(deps: AttentionDeps) {
  const lastState = new Map<string, string>();
  let badge = 0;

  const refreshBadge = (): void => {
    const count = deps.openDecisions();
    if (count === badge) return;
    badge = count;
    deps.setBadge(count);
  };

  return function observe<C extends FromMainChannelName>(channel: C, payload: FromMainPayload<C>): void {
    if (channel === MainToRendererChannels.decisionOpen) {
      const { sessionId, decision } = payload as FromMainPayload<typeof MainToRendererChannels.decisionOpen>;
      refreshBadge();
      if (!deps.windowFocused()) {
        deps.notify({ title: "Decision needed", body: noteBody(decision.title), sessionId });
      }
      return;
    }
    if (channel === MainToRendererChannels.decisionResolved) {
      refreshBadge();
      return;
    }
    if (channel === MainToRendererChannels.agentState) {
      const { sessionId, state } = payload as FromMainPayload<typeof MainToRendererChannels.agentState>;
      // A session that was stopped or closed no longer counts toward the badge.
      refreshBadge();
      const previous = lastState.get(sessionId);
      lastState.set(sessionId, state);
      // The same state is pushed more than once; only the turn into it is news.
      if (previous === state || (state !== "completed" && state !== "failed")) return;
      if (deps.windowFocused()) return;
      deps.notify({
        title: state === "completed" ? "Task finished" : "Task failed",
        body: noteBody(deps.taskOf(sessionId)),
        sessionId,
      });
    }
  };
}
