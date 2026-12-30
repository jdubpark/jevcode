import { agentStateLabel, displayUntrusted } from "@jevcode/trace-viewer/model";
import { useEffect, useState } from "react";

import type { RepoOpenedPayload, SessionStatePayload } from "../payload-types.js";

import type { SessionSummary } from "../../shared/local-channels.js";
import { getBridge } from "../bridge.js";
import { Glyph, type GlyphName } from "./glyph.js";
import { promptFirstLine } from "./prompt-line.js";
import { relativeAge } from "./relative-time.js";

interface SessionSwitcherProps {
  repo: RepoOpenedPayload | null;
  sessionState: SessionStatePayload | null;
  /** Shows the repository's task box (its draft session). */
  onNewTask: () => void;
}

/** Ages have minute resolution; a 30 s refresh keeps them within half a minute of the truth. */
export const AGE_REFRESH_MS = 30_000;

const STATE_GLYPH: Record<SessionSummary["state"], GlyphName> = {
  starting: "live",
  running: "live",
  waiting_decision: "fork",
  paused: "pause",
  completed: "check",
  failed: "alert",
};

export function SessionSwitcher(props: SessionSwitcherProps) {
  const bridge = getBridge();
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [now, setNow] = useState(() => Date.now());
  // The listed sessions run on in the background, so a change of any session reads the list again.
  const [changes, setChanges] = useState(0);
  useEffect(() => bridge.on("session:state", () => setChanges((count) => count + 1)), [bridge]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), AGE_REFRESH_MS);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!props.repo) {
      setSessions([]);
      return;
    }
    void bridge.repo
      .listSessions(props.repo.repoId)
      .then((list) => {
        setSessions(list);
        setNow(Date.now());
      })
      .catch((error: unknown) => {
        console.error("failed to list sessions", error);
      });
  }, [bridge, props.repo, props.sessionState?.sessionId, changes]);

  if (!props.repo) return null;

  // The draft session (no task yet) is the task box itself, so it is not a row; the "+" is lit while it is shown.
  const onDraft = props.sessionState !== null && (props.sessionState.prompt ?? "") === "";
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Sessions</h2>
        <button
          type="button"
          className={`quiet-icon${onDraft ? " active" : ""}`}
          aria-label="New task"
          aria-pressed={onDraft}
          title="New task"
          onClick={props.onNewTask}
        >
          <Glyph name="plus" />
        </button>
      </div>
      {sessions.length === 0 ? (
        <p className="side-empty">No tasks yet.</p>
      ) : (
        <ul className="side-list">
          {sessions.map((session) => {
            const active = session.sessionId === props.sessionState?.sessionId;
            return (
              <li key={session.sessionId}>
                <button
                  type="button"
                  className={`side-row${active ? " on" : ""}`}
                  title={`${displayUntrusted(session.prompt, { multiline: true })} · ${agentStateLabel(session.state)}`}
                  aria-current={active ? "true" : undefined}
                  onClick={() => void bridge.session.switchTo(session.sessionId)}
                >
                  <Glyph name={STATE_GLYPH[session.state]} />
                  <span className="side-label">{displayUntrusted(promptFirstLine(session.prompt))}</span>
                  <span className="side-meta">{relativeAge(session.startedAt, now)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
