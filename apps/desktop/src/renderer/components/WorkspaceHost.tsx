import { setActionDispatcher } from "@jevcode/ui-catalog";
import { useCallback, useEffect, useReducer, useState } from "react";

import type { AgentInstructionStatePayload } from "../../shared/api.js";
import { getBridge } from "../bridge.js";
import type { RepoOpenedPayload, SessionStatePayload } from "../payload-types.js";
import { EmbeddedWorkspace } from "../workspace/EmbeddedWorkspace.js";
import { PromptDock } from "../workspace/PromptDock.js";
import { SurfacesContext, useSessionSurfaces } from "../workspace/session-surfaces.js";
import { appendPrefill, composerReducer, initialComposer } from "./composer-prefill.js";
import { TaskPrompt } from "./TaskPrompt.js";

interface WorkspaceHostProps {
  repo: RepoOpenedPayload | null;
  sessionState: SessionStatePayload | null;
  agentLine: string;
  taskSeed: string;
  onStart: (prompt: string) => void | Promise<void>;
  /** Shows the repository's task box holding `seed`. */
  onNewTask: (seed: string) => void;
  onOpenRepo: () => Promise<void>;
}

/**
 * The main window's center column (spec §3.1, §9): TaskPrompt before the first
 * prompt, then the embedded viewer for the active session above the prompt
 * dock. The composer's draft lives here so that both the dock and the viewer's
 * "Request changes" (mainHost) feed the same composerReducer.
 */
export function WorkspaceHost(props: WorkspaceHostProps) {
  const bridge = getBridge();
  const sessionId = props.sessionState?.sessionId ?? null;
  const surfaces = useSessionSurfaces(bridge, props.sessionState);
  const [pending, setPending] = useState<AgentInstructionStatePayload["pending"]>([]);
  const [composer, dispatchComposer] = useReducer(composerReducer, sessionId, initialComposer);
  const noteSessionId = composer.held?.note.sessionId ?? null;
  const repoId = props.repo?.repoId ?? null;
  const [noteTarget, setNoteTarget] = useState<{ sessionId: string; prompt: string | undefined } | null>(null);

  // A surface's button acts on the session it is shown for, and the surface hears whether main took the action.
  useEffect(() => {
    if (sessionId === null) return undefined;
    setActionDispatcher((action, params) => bridge.action.invoke(sessionId, action, params));
    return () => {
      setActionDispatcher(undefined);
    };
  }, [bridge, sessionId]);

  useEffect(() => {
    setPending([]);
    if (!sessionId) return undefined;
    return bridge.onInstructionState((instructionState) => {
      if (instructionState.sessionId === sessionId) setPending(instructionState.pending);
    });
  }, [bridge, sessionId]);

  useEffect(() => {
    if (noteSessionId === null || repoId === null) return undefined;
    let cancelled = false;
    void bridge.repo
      .listSessions(repoId)
      .then((sessions) => {
        if (cancelled) return;
        setNoteTarget({ sessionId: noteSessionId, prompt: sessions.find((s) => s.sessionId === noteSessionId)?.prompt });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [bridge, repoId, noteSessionId]);

  useEffect(() => {
    dispatchComposer({ type: "sessionChanged", sessionId });
  }, [sessionId]);

  useEffect(() => {
    return bridge.onComposerPrefill((payload) => {
      dispatchComposer({ type: "prefill", payload });
    });
  }, [bridge]);

  const onRequestChanges = useCallback(
    (text: string) => {
      if (sessionId !== null) dispatchComposer({ type: "prefill", payload: { sessionId, text } });
    },
    [sessionId],
  );

  // A session without a task is the repository's draft session: the task box.
  const activePrompt = props.sessionState?.prompt ?? "";
  if (activePrompt.trim().length === 0 || sessionId === null) {
    return (
      <section className="workspace workspace-onboarding">
        <TaskPrompt
          // One box per draft: a start that finishes later must not clear or report into another draft's box.
          key={sessionId}
          repo={props.repo}
          agentLine={props.agentLine}
          seed={props.taskSeed}
          onSubmit={props.onStart}
          onOpenRepo={props.onOpenRepo}
        />
      </section>
    );
  }
  const resumable = props.sessionState?.resumable !== false;

  return (
    <section className="workspace workspace-session">
      <SurfacesContext.Provider value={surfaces}>
        <EmbeddedWorkspace
          key={sessionId}
          sessionId={sessionId}
          canAnswer={resumable}
          repoRoot={props.repo?.gitRoot ?? null}
          onRequestChanges={onRequestChanges}
        />
      </SurfacesContext.Provider>
      <PromptDock
        bridge={bridge}
        sessionId={sessionId}
        state={props.sessionState?.state ?? null}
        resumable={resumable}
        baselineMissing={props.sessionState?.baselineMissing === true}
        // The new task starts from this one; a review note written for it goes along.
        onNewTask={() => {
          const note = composer.draft.trim();
          props.onNewTask(note.length === 0 ? activePrompt : appendPrefill(activePrompt, note));
        }}
        composer={composer}
        dispatch={dispatchComposer}
        pending={pending}
        noteTargetPrompt={noteTarget?.sessionId === noteSessionId ? noteTarget?.prompt : undefined}
      />
    </section>
  );
}
