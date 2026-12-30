import { agentStateLabel } from "@jevcode/trace-viewer/model";

import type { SessionStatePayload } from "../payload-types.js";

/** The state of a session as the window names it. An agent that has ended its turn is finishing until its last edits are read. */
export function sessionStateLabel(session: Pick<SessionStatePayload, "state" | "finishing">): string {
  return session.finishing === true ? "Finishing" : agentStateLabel(session.state);
}
