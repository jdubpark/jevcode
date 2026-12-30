import { useActions } from "@json-render/react";
import { useContext, useState } from "react";

import type { AnswerDecisionParams, DecisionProps } from "@jevcode/contracts";

import { actionErrorText } from "../actions.js";
import { SurfaceReadOnlyContext } from "../read-only.js";

export function Decision({ props }: { props: DecisionProps }) {
  const { execute } = useActions();
  const readOnly = useContext(SurfaceReadOnlyContext);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const answerRef = props.actions?.find((a) => a.action === "answer_decision");
  const delegateRef = props.actions?.find(
    (a) => a.action === "delegate_decision",
  );
  const answerParams = answerRef?.params as AnswerDecisionParams | undefined;
  const decisionKey =
    answerParams !== undefined && Object.keys(answerParams.decision).length > 0
      ? (Object.keys(answerParams.decision)[0] ?? "decision")
      : "decision";
  const decisionId = answerParams?.decisionId ?? props.decisionId;
  const evidence = answerParams?.evidence;

  /** Marks the choice while it is sent. A refused answer takes the mark back and says why: nothing was chosen. */
  const send = (mark: string, action: string, params: Record<string, unknown>): void => {
    setSelected(mark);
    setError(null);
    execute({ action, params }).catch((cause: unknown) => {
      setSelected((current) => (current === mark ? null : current));
      setError(actionErrorText(cause));
    });
  };

  const choose = (optionId: string) => {
    const params: Record<string, unknown> = {
      decisionId,
      decision: { [decisionKey]: optionId },
    };
    if (evidence !== undefined) {
      params.evidence = evidence;
    }
    send(optionId, "answer_decision", params);
  };

  const delegate = () => {
    send("delegated", "delegate_decision", {
      decisionId:
        (delegateRef?.params as { decisionId?: string } | undefined)
          ?.decisionId ?? props.decisionId,
    });
  };

  return (
    <div className="jevcode-decision" data-testid="decision">
      <span className="jevcode-severity" data-severity={props.severity}>
        {props.severity}
      </span>
      <h3 className="jevcode-title">{props.title}</h3>
      <p className="jevcode-context">{props.context}</p>
      <div className="jevcode-options">
        {props.options.map((option) => (
          <div
            key={option.id}
            className="jevcode-option"
            data-option-id={option.id}
            data-selected={selected === option.id ? "true" : "false"}
          >
            <div className="jevcode-option-head">
              <span className="jevcode-option-label">{option.label}</span>
              {readOnly ? null : (
                <button
                  type="button"
                  data-testid={`choose-${option.id}`}
                  aria-pressed={selected === option.id}
                  onClick={() => choose(option.id)}
                >
                  {selected === option.id ? "Selected" : "Choose"}
                </button>
              )}
            </div>
            <p className="jevcode-option-description">{option.description}</p>
            {option.tradeoffs !== undefined && option.tradeoffs.length > 0 ? (
              <table
                className="jevcode-tradeoffs"
                data-testid={`tradeoffs-${option.id}`}
              >
                <thead>
                  <tr>
                    <th>dimension</th>
                    <th>consequence</th>
                  </tr>
                </thead>
                <tbody>
                  {option.tradeoffs.map((tradeoff, index) => (
                    <tr key={index}>
                      <td>{tradeoff.dimension}</td>
                      <td>{tradeoff.consequence}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}
          </div>
        ))}
      </div>
      {readOnly ? null : (
        <button
          type="button"
          className="jevcode-delegate"
          data-testid="delegate"
          aria-pressed={selected === "delegated"}
          onClick={delegate}
        >
          {selected === "delegated" ? "Agent will decide" : "Let the agent decide"}
        </button>
      )}
      {error !== null ? (
        <p className="jevcode-action-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
