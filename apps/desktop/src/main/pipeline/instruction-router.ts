import { MainToRendererChannels } from "@jevcode/contracts";
import type { AgentInstruction } from "@jevcode/contracts";
import type { JevcodeDb } from "@jevcode/storage";

import type { AgentInstructionStatePayload } from "../../shared/local-channels.js";
import type { EmitFn } from "./types.js";

export type InstructionDeliveryResult = "delivered" | "queued" | "declined";

/**
 * Local seam between the durable instruction inbox and the agent adapter.
 * The real adapter wiring lands in a later glue commit; the router only
 * depends on this interface so it is fully testable with a fake deliverer.
 */
export interface InstructionDeliverer {
  /**
   * Attempt to hand an instruction to the agent.
   * - "delivered": the agent runs it.
   * - "queued": the agent keeps it, or was started with it and has not reported the turn yet. The inbox row says
   *   later what became of it.
   * - "declined": the agent cannot take it now; keep it pending in the inbox.
   */
  deliver(instruction: AgentInstruction): Promise<InstructionDeliveryResult>;
  /** The instruction that the session's agent was started with, until the agent reports its turn or ends. */
  starting(sessionId: string): string | null;
  /** Best-effort withdrawal of an undelivered instruction from the agent. */
  cancel(instructionId: string): Promise<void>;
}

export interface InstructionRouterDeps {
  db: JevcodeDb;
  deliverer: InstructionDeliverer;
  emit: EmitFn;
  log?: (message: string) => void;
}

/**
 * The session's instructions that a person still has to know about: those that wait, and those that may have run. The
 * one that the agent is being started with (`starting`) is neither, and is left out.
 */
export function openInstructions(
  db: JevcodeDb,
  sessionId: string,
  starting: string | null,
): AgentInstructionStatePayload["pending"] {
  return db
    .listOpenInstructions(sessionId)
    .filter((record) => record.instructionId !== starting)
    .map((record) => ({
      id: record.instructionId,
      mode: record.mode,
      text: record.text,
      createdAt: record.createdAt,
      ...(record.status === "launching" ? { mayHaveRun: true } : {}),
    }));
}

/** The session's stored instructions that have not run, oldest first. */
export function waitingInstructions(db: JevcodeDb, sessionId: string): AgentInstruction[] {
  return db
    .listPendingInstructions(sessionId)
    .map((record) => ({ id: record.instructionId, sessionId, mode: record.mode, text: record.text }));
}

/**
 * Durable instruction admission routing. Every instruction is first persisted
 * to the storage inbox (idempotent by (sessionId, instructionId)) and only
 * then offered to the deliverer. The inbox alone says which instructions still
 * have to run: only a pending row is offered, and the agent adapter claims the
 * row before it launches the process that runs it.
 */
export class InstructionRouter {
  private readonly db: JevcodeDb;
  private readonly deliverer: InstructionDeliverer;
  private readonly emit: EmitFn;
  private readonly log: (message: string) => void;

  constructor(deps: InstructionRouterDeps) {
    this.db = deps.db;
    this.deliverer = deps.deliverer;
    this.emit = deps.emit;
    this.log = deps.log ?? (() => {});
  }

  async admit(sessionId: string, instruction: AgentInstruction): Promise<void> {
    this.db.upsertInstruction({
      sessionId,
      instructionId: instruction.id,
      mode: instruction.mode,
      text: instruction.text,
    });
    await this.attemptDelivery(sessionId, instruction);
    this.emitState(sessionId);
  }

  async cancelInstruction(
    sessionId: string,
    instructionId: string,
  ): Promise<void> {
    if (this.deliverer.starting(sessionId) === instructionId) {
      // Too late: the agent was started with it.
      this.emitState(sessionId);
      return;
    }
    // The durable mark comes first: even if the agent-side cancel fails, the
    // inbox reflects the user's intent and the glue can reconcile later.
    this.db.markInstructionCancelled(sessionId, instructionId);
    try {
      await this.deliverer.cancel(instructionId);
    } catch (error) {
      this.log(
        `cancel of instruction ${instructionId} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    this.emitState(sessionId);
  }

  /**
   * Boot-time reconciliation: re-offer every durable pending instruction for
   * the session and push the resulting inbox state. Instructions the agent
   * cannot take yet stay pending, so admission survives restarts.
   */
  async reloadPending(sessionId: string): Promise<void> {
    for (const instruction of waitingInstructions(this.db, sessionId)) await this.attemptDelivery(sessionId, instruction);
    this.emitState(sessionId);
  }

  /** What the window shows of the session's inbox. */
  open(sessionId: string): AgentInstructionStatePayload["pending"] {
    return openInstructions(this.db, sessionId, this.deliverer.starting(sessionId));
  }

  private emitState(sessionId: string): void {
    this.emit(MainToRendererChannels.agentInstructionState, { sessionId, pending: this.open(sessionId) });
  }

  private async attemptDelivery(
    sessionId: string,
    instruction: AgentInstruction,
  ): Promise<void> {
    // Read again for each offer: it can be delivered or cancelled while an earlier one is offered.
    if (this.db.getInstruction(sessionId, instruction.id)?.status !== "pending") return;
    try {
      const result = await this.deliverer.deliver(instruction);
      if (result === "delivered") {
        this.db.markInstructionDelivered(sessionId, instruction.id);
      }
      // "queued"/"declined": the inbox row stays pending.
    } catch (error) {
      this.log(
        `delivery of instruction ${instruction.id} failed: ${error instanceof Error ? error.message : String(error)}; keeping pending`,
      );
    }
  }
}
