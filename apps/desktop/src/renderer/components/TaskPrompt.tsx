import { useState } from "react";

import type { RepoOpenedPayload } from "../payload-types.js";
import { Glyph } from "./glyph.js";

interface TaskPromptProps {
  repo: RepoOpenedPayload | null;
  agentLine: string;
  /** The text the box starts with: empty, or the task of the ended session that New task came from. */
  seed: string;
  onSubmit: (prompt: string) => void | Promise<void>;
  /** First run: the system folder picker. */
  onOpenRepo: () => Promise<void>;
}

export function TaskPrompt(props: TaskPromptProps) {
  const [prompt, setPrompt] = useState(props.seed);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    const text = prompt.trim();
    if (!props.repo || text.length === 0 || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await props.onSubmit(text);
      setPrompt("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(false);
    }
  };

  const openRepo = (): void => {
    setError(null);
    void props.onOpenRepo().catch((cause: unknown) => {
      setError(cause instanceof Error ? cause.message : String(cause));
    });
  };

  return (
    <section className="task-launcher">
      <div className="task-launcher-copy">
        <h1>What are we building?</h1>
        <p>
          Describe the outcome. Jevcode will keep the decisions, changes, and
          verification visible as it works.
        </p>
      </div>
      <div className="task-composer">
      <textarea
        className="task-input"
        placeholder={
          props.repo
            ? "Add rate limiting, stop for the Redis fallback decision, then verify the API behavior…"
            : "Open a repository first"
        }
        disabled={!props.repo || submitting}
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault();
            void submit();
          }
        }}
      />
        <div className="task-composer-footer">
          <span className="task-agent-line">{props.agentLine}</span>
          {props.repo ? <span className="task-shortcut">⌘ ↵</span> : null}
          {props.repo ? (
            <button
              type="button"
              className="primary-button"
              disabled={prompt.trim().length === 0 || submitting}
              onClick={() => void submit()}
            >
              {submitting ? "Starting…" : "Start task"}
            </button>
          ) : (
            // No repository yet: the one thing that can be done from here is to open one.
            <button type="button" className="primary-button task-open-repo" onClick={openRepo}>
              <Glyph name="folder" />
              Open repository
            </button>
          )}
        </div>
        {error !== null ? (
          <p className="form-error" role="alert">{error}</p>
        ) : null}
      </div>
    </section>
  );
}
