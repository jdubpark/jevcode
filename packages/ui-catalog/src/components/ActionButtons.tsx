import { useActions } from "@json-render/react";
import { useContext, useState } from "react";

import type { ActionRef } from "@jevcode/contracts";

import { actionErrorText } from "../actions.js";
import { SurfaceReadOnlyContext } from "../read-only.js";

const ACTION_LABELS: Record<string, string> = {
  answer_decision: "Answer decision",
  delegate_decision: "Let the agent decide",
  restore_previous_api_semantics: "Restore previous API semantics",
  inspect_call_sites: "Inspect call sites",
  show_exact_diff: "Show exact diff",
  accept_changes: "Accept changes",
  request_changes: "Request changes",
  continue_task: "Continue task",
  open_terminal: "Open terminal",
  interrupt_agent: "Interrupt agent",
  pin_surface: "Pin surface",
  dismiss_surface: "Dismiss",
};

export function ActionButtons({ actions }: { actions: ActionRef[] }) {
  const { execute } = useActions();
  const readOnly = useContext(SurfaceReadOnlyContext);
  const [error, setError] = useState<string | null>(null);
  if (readOnly) return null;
  return (
    <div className="jevcode-actions" data-testid="action-buttons">
      {actions.map((ref, index) => (
        <button
          key={`${ref.action}-${index}`}
          type="button"
          data-action={ref.action}
          onClick={() => {
            setError(null);
            execute({
              action: ref.action,
              params: ref.params as Record<string, unknown>,
            }).catch((cause: unknown) => {
              setError(actionErrorText(cause));
            });
          }}
        >
          {ACTION_LABELS[ref.action] ?? ref.action}
        </button>
      ))}
      {error !== null ? (
        <p className="jevcode-action-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
