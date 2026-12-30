import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import {
  transition,
  serializeStructuredDecision,
  defaultNormalizerContext,
  InstructionQueue,
  SerialQueue,
  type InstructionStore,
  type AgentLifecycleEvent,
  type EventNormalizerContext,
} from "@jevcode/agent-core";
import {
  NormalizedAgentEventSchema,
  newId,
  type AgentDetection,
  type AgentInterruptReason,
  type AgentInstruction,
  type AgentSession,
  type AgentState,
  type CodingAgentAdapter,
  type NormalizedAgentEvent,
  type StartSessionInput,
  type StructuredDecision,
  type Unsubscribe,
} from "@jevcode/contracts";
import pty, { type IPty } from "node-pty";

import { detectAuthFailure } from "./auth.js";
import { extractCodexThreadId, mapCodexJsonlEvent, reportsCodexTurn } from "./jsonl.js";
import { initialTranscriptState, parseTranscriptLine } from "./fallback.js";

export type InstructionDeliveryStatus = "delivered" | "queued" | "declined";

/**
 * The lasting record of which instructions ran. The adapter asks it before each launch, so that a repeated offer, a
 * late cancel or a crash cannot make one instruction run twice.
 */
export interface InstructionDelivery {
  /** The instructions that have not run, oldest first. The adapter may hold only some of them. */
  waiting(): readonly AgentInstruction[];
  /** Called right before the process that runs the instruction starts. False: it was taken or cancelled, do not run it. */
  claim(instructionId: string): boolean;
  /** Codex reported the turn that runs the instruction. */
  delivered(instructionId: string): void;
  /** The instruction certainly did not run, so it waits again. */
  release(instructionId: string): void;
  /** The process ended before Codex reported a turn, and nothing says whether the instruction ran. It is not run again. */
  unknown(instructionId: string): void;
}

export interface CodexAdapterOptions {
  binPath?: string;
  useJson?: boolean;
  sandboxArgs?: string[];
  env?: Record<string, string>;
  now?: () => string;
  sessionId?: string;
  warn?: (message: string) => void;
  instructionStore?: InstructionStore;
  delivery?: InstructionDelivery;
}

const DEFAULT_SANDBOX_ARGS = ["--dangerously-bypass-approvals-and-sandbox"];

const THREAD_ID_WAIT_MS = 30_000;

function resolveSandboxArgs(optionArgs: string[] | undefined): string[] {
  if (optionArgs !== undefined) {
    return optionArgs;
  }
  const override = process.env["JEVCODE_CODEX_SANDBOX_ARGS"];
  if (override !== undefined) {
    return override.trim() === "" ? [] : override.split(/\s+/);
  }
  return DEFAULT_SANDBOX_ARGS;
}

export type DeliveryAwareCodingAgentAdapter = Omit<
  CodingAgentAdapter,
  "sendInstruction"
> & {
  sendInstruction(input: AgentInstruction): Promise<InstructionDeliveryStatus>;
};

export class CodexAdapter implements DeliveryAwareCodingAgentAdapter
{
  readonly id = "codex" as const;

  private readonly binPath: string;
  private readonly useJson: boolean;
  private readonly sandboxArgs: string[];
  private readonly extraEnv: Record<string, string>;
  private readonly now: () => string;
  private readonly pinnedSessionId: string | undefined;
  private readonly warnFn: (message: string) => void;

  private readonly ops = new SerialQueue();
  private readonly queue: InstructionQueue;
  private readonly delivery: InstructionDelivery | undefined;

  private ptyProc: IPty | null = null;
  private state: AgentState = "starting";
  private sessionId = "";
  private threadId: string | null = null;
  private context: EventNormalizerContext | null = null;
  private transcriptState = initialTranscriptState();
  private lineBuffer = "";
  private terminalEventSeen = false;
  private dataReceived = false;
  private writeQueue: string[] = [];
  private cwd = "";
  private approvalMode: StartSessionInput["approvalMode"];
  private model: string | undefined;
  private reasoningEffort: string | undefined;
  private deliveredIds = new Set<string>();
  /** The instruction that the running process was started with, until Codex reports its turn or the process ends. */
  private launching: Pick<AgentInstruction, "id" | "text" | "mode"> | null = null;
  private autoRelayArmed = true;
  private threadWaiters: { resolve: (ok: boolean) => void; timer: NodeJS.Timeout }[] =
    [];
  private stallTimer: NodeJS.Timeout | null = null;
  private stallNotified = false;
  // D10: the process that interrupt() signalled. Its first terminal signal
  // becomes one agent_interrupted; later ones are dropped.
  private interruptedProc: IPty | null = null;
  private interruptReported = false;

  private readonly eventHandlers = new Set<(e: NormalizedAgentEvent) => void>();
  private readonly exitHandlers = new Set<(code: number) => void>();

  constructor(options: CodexAdapterOptions = {}) {
    this.binPath =
      options.binPath ?? process.env["JEVCODE_CODEX_BIN"] ?? "codex";
    this.useJson = options.useJson ?? true;
    this.sandboxArgs = resolveSandboxArgs(options.sandboxArgs);
    this.extraEnv = options.env ?? {};
    this.now = options.now ?? (() => new Date().toISOString());
    this.pinnedSessionId = options.sessionId;
    this.warnFn = options.warn ?? ((message) => console.warn(message));
    this.queue = new InstructionQueue({ store: options.instructionStore });
    this.delivery = options.delivery;
  }

  private warn(message: string): void {
    this.warnFn(`[codex-adapter] ${message}`);
  }

  getState(): AgentState {
    return this.state;
  }

  getThreadId(): string | null {
    return this.threadId;
  }

  pendingInstructions(): AgentInstruction[] {
    return this.queue.pending();
  }

  cancelInstruction(id: string): boolean {
    return this.queue.cancel(id);
  }

  async detect(): Promise<AgentDetection> {
    const bin = resolveBinPath(this.binPath);
    if (bin === null) {
      return { available: false, error: `codex binary not found: ${this.binPath}` };
    }
    const result = spawnSync(bin, ["--version"], {
      encoding: "utf8",
      env: { ...process.env, ...this.extraEnv },
    });
    if (result.error !== undefined) {
      return {
        available: false,
        path: bin,
        error: `failed to run codex: ${result.error.message}`,
      };
    }
    const version = result.stdout.trim().match(/(\d+\.\d+\.\d+)/)?.[1];
    if (result.status === 0 && version !== undefined) {
      return { available: true, version, path: bin };
    }
    return {
      available: false,
      path: bin,
      error: `codex --version exited with code ${result.status ?? "unknown"}: ${result.stderr.trim()}`,
    };
  }

  async startSession(input: StartSessionInput): Promise<AgentSession> {
    return this.ops.run(async () => {
      if (this.ptyProc !== null) {
        throw new Error("codex session already running");
      }
      const sessionId = this.pinnedSessionId ?? randomUUID();
      this.sessionId = sessionId;
      this.cwd = input.cwd;
      this.approvalMode = input.approvalMode;
      this.model = input.model;
      this.reasoningEffort = input.reasoningEffort;
      this.state = "starting";
      this.threadId = null;
      this.context = { ...defaultNormalizerContext(sessionId), turnId: newId("turn") };
      this.deliveredIds = new Set();
      this.autoRelayArmed = true;

      const args = [
        "exec",
        "--json",
        "--color",
        "never",
        "-C",
        input.cwd,
        ...this.approvalArgs(input.approvalMode),
        ...this.sandboxArgs,
        ...(input.model !== undefined ? ["--model", input.model] : []),
        ...(input.reasoningEffort !== undefined
          ? ["-c", `model_reasoning_effort="${input.reasoningEffort}"`]
          : []),
        input.prompt,
      ];

      this.spawnProcess(args, input.cwd, input.env);
      this.started(input.prompt);

      return {
        sessionId,
        agentId: "codex",
        repoPath: input.repoPath,
        cwd: input.cwd,
        startedAt: new Date().toISOString(),
      };
    });
  }

  async sendInstruction(
    input: AgentInstruction,
  ): Promise<InstructionDeliveryStatus> {
    return this.ops.run(async () => {
      if (input.sessionId !== this.sessionId) {
        throw new Error(
          `codex instruction sessionId ${input.sessionId} does not match session ${this.sessionId}`,
        );
      }
      if (this.holds(input.id)) return "queued";
      return input.mode === "steer"
        ? this.deliverSteer(input.id, input.text)
        : this.enqueueInstruction(input.id, input.text);
    });
  }

  async sendDecision(input: StructuredDecision): Promise<void> {
    return this.ops.run(async () => {
      const text = serializeStructuredDecision(input);
      const instructionId = `decision:${input.decisionId}`;
      const hasInstruction =
        input.instruction !== undefined && input.instruction.trim().length > 0;
      if (hasInstruction) {
        await this.deliverSteer(instructionId, text);
      } else {
        this.enqueueInstruction(instructionId, text);
      }
      this.applyEvent("decision_resolved");
    });
  }

  async interrupt(): Promise<void> {
    return this.ops.run(() => {
      if (this.ptyProc === null && this.threadId === null) {
        this.warn(
          `interrupt() ignored: codex session is not running (state ${this.state})`,
        );
        return;
      }
      if (this.ptyProc === null) {
        this.warn(`interrupt() ignored: no codex process is running (state ${this.state})`);
        return;
      }
      this.write("\u0003");
      this.interruptedProc = this.ptyProc;
      this.applyEvent("interrupted");
    });
  }

  async resume(): Promise<void> {
    return this.ops.run(() => {
      // A process whose turn has ended takes nothing more, although it may not have exited yet.
      if (this.ptyProc !== null && !this.terminalEventSeen) {
        this.write("\n");
        this.applyEvent("resumed");
        return;
      }
      if (this.threadId !== null) {
        this.autoRelayArmed = true;
        if (!this.launchNextWaiting()) this.spawnResume("Continue the task.");
        return;
      }
      this.warn(`resume() ignored: codex session is not running (state ${this.state})`);
    });
  }

  async stop(): Promise<void> {
    return this.ops.run(() => {
      if (this.ptyProc === null && this.threadId === null) {
        this.warn(`stop() ignored: codex session is not running (state ${this.state})`);
        return;
      }
      this.settleLaunch("unknown");
      this.terminalEventSeen = true;
      this.ptyProc?.kill();
      this.ptyProc = null;
      this.applyEvent("completed");
    });
  }

  onEvent(handler: (e: NormalizedAgentEvent) => void): Unsubscribe {
    this.eventHandlers.add(handler);
    return () => {
      this.eventHandlers.delete(handler);
    };
  }

  onExit(handler: (code: number) => void): Unsubscribe {
    this.exitHandlers.add(handler);
    return () => {
      this.exitHandlers.delete(handler);
    };
  }

  private approvalArgs(
    mode: StartSessionInput["approvalMode"],
  ): string[] {
    if (mode === "never") return ["-c", "approval_policy=never"];
    if (mode === "on-failure") return ["-c", "approval_policy=on-failure"];
    return [];
  }

  /** It waits here for a resume or the end of the turn, or the running process was started with it. */
  private holds(id: string): boolean {
    return this.launching?.id === id || this.queue.pending().some((entry) => entry.id === id);
  }

  private enqueueInstruction(
    id: string,
    text: string,
  ): InstructionDeliveryStatus {
    if (this.deliveredIds.has(id)) {
      return "delivered";
    }
    if (this.ptyProc === null && this.threadId === null) {
      return "declined";
    }
    this.queue.enqueue({
      id,
      sessionId: this.sessionId,
      text,
      mode: "queue",
    });
    this.emitUserMessage(text);
    return "queued";
  }

  private async deliverSteer(
    id: string,
    text: string,
  ): Promise<InstructionDeliveryStatus> {
    if (this.deliveredIds.has(id)) {
      return "delivered";
    }
    const relaunchable = await this.ensureRelaunchable();
    if (!relaunchable || !this.claim(id)) {
      return "declined";
    }
    if (this.ptyProc !== null && !this.terminalEventSeen) {
      // D10: the running turn ends because of the steer, not a failure.
      this.reportInterrupt("steer");
    }
    this.terminateRunningProcess();
    this.launchClaimed({ id, text, mode: "steer" });
    this.emitUserMessage(text);
    return "queued";
  }

  private claim(id: string): boolean {
    return this.delivery?.claim(id) ?? true;
  }

  /** Runs a claimed instruction in a new process of the thread. settleLaunch says later whether it ran. */
  private launchClaimed(instruction: Pick<AgentInstruction, "id" | "text" | "mode">): void {
    this.settleLaunch("unknown");
    this.launching = instruction;
    try {
      this.spawnResume(instruction.text);
    } catch (error) {
      this.settleLaunch("release");
      throw error;
    }
  }

  /** What became of the instruction that the process was started with. Only a released one can be launched again. */
  private settleLaunch(outcome: "delivered" | "release" | "unknown"): void {
    const launched = this.launching;
    if (launched === null) return;
    this.launching = null;
    if (outcome === "release") {
      this.queue.enqueue({ ...launched, sessionId: this.sessionId });
    } else {
      this.queue.markDelivered(launched.id);
    }
    if (outcome === "delivered") this.deliveredIds.add(launched.id);
    this.delivery?.[outcome](launched.id);
  }

  /**
   * Runs the oldest instruction of the lasting record that has not run, then what was sent here without one. False
   * when nothing waits.
   */
  private launchNextWaiting(): boolean {
    this.settleLaunch("unknown");
    const held = this.queue.pending();
    const isHeld = (id: string): boolean => held.some((entry) => entry.id === id);
    for (const next of [...(this.delivery?.waiting() ?? []), ...held]) {
      if (!this.claim(next.id)) {
        this.queue.cancel(next.id);
        continue;
      }
      this.launchClaimed(next);
      // One that was never taken, such as a steer that gave up on a slow start, is said here for the first time.
      if (!isHeld(next.id)) this.emitUserMessage(next.text);
      return true;
    }
    return false;
  }

  private ensureRelaunchable(): Promise<boolean> {
    if (this.threadId !== null) {
      return Promise.resolve(true);
    }
    if (this.ptyProc === null) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      const waiter = {
        resolve,
        timer: setTimeout(() => {
          this.threadWaiters = this.threadWaiters.filter((w) => w !== waiter);
          resolve(false);
        }, THREAD_ID_WAIT_MS),
      };
      waiter.timer.unref?.();
      this.threadWaiters.push(waiter);
    });
  }

  private flushThreadWaiters(ok: boolean): void {
    for (const waiter of this.threadWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve(ok);
    }
  }

  private terminateRunningProcess(): void {
    if (this.ptyProc === null) {
      return;
    }
    this.terminalEventSeen = true;
    this.ptyProc.kill();
  }

  private emitUserMessage(text: string): void {
    if (this.context !== null) {
      this.emit({
        type: "agent_message",
        sessionId: this.sessionId,
        role: "user",
        text,
        ts: this.now(),
      });
    }
  }

  private spawnResume(promptText: string): void {
    const threadId = this.threadId;
    if (threadId === null || this.context === null) {
      throw new Error("codex session is not running and no thread id is available");
    }
    const args = [
      "exec",
      "resume",
      threadId,
      "--json",
      "--color",
      "never",
      "-C",
      this.cwd,
      ...this.approvalArgs(this.approvalMode),
      ...this.sandboxArgs,
      ...(this.model !== undefined ? ["--model", this.model] : []),
      ...(this.reasoningEffort !== undefined
        ? ["-c", `model_reasoning_effort="${this.reasoningEffort}"`]
        : []),
      promptText,
    ];
    this.spawnProcess(args, this.cwd, {});
    this.state = "starting";
    // One turn per Codex process: every event of the relaunched process
    // carries the new turn id.
    this.context = { ...this.context, turnId: newId("turn") };
    this.started(promptText);
  }

  /** Recorded once the process exists. Its output arrives later, so this is still the turn's first event. */
  private started(prompt: string): void {
    this.emit({
      type: "agent_started",
      sessionId: this.sessionId,
      prompt,
      ts: this.now(),
    });
    this.applyEvent("agent_started");
  }

  private spawnProcess(
    args: string[],
    cwd: string,
    extraEnv: Record<string, string>,
  ): void {
    let proc: IPty;
    try {
      proc = pty.spawn(this.binPath, args, {
        name: "xterm-256color",
        cols: 120,
        rows: 30,
        cwd,
        env: { ...process.env, ...this.extraEnv, ...extraEnv },
      });
    } catch (error) {
      // Nothing has changed: no process runs, and the caller can ask again.
      throw new Error(`Codex could not be started (${error instanceof Error ? error.message : String(error)}). Try again.`);
    }
    this.ptyProc = proc;
    this.terminalEventSeen = false;
    this.interruptedProc = null;
    this.interruptReported = false;
    this.dataReceived = false;
    this.writeQueue = [];
    this.lineBuffer = "";
    this.transcriptState = initialTranscriptState();

    proc.onData((data) => {
      if (this.ptyProc === proc) this.handleData(data);
    });
    proc.onExit(({ exitCode, signal }) => {
      // The end of a process that a later one replaced says nothing about the session.
      if (this.ptyProc !== null && this.ptyProc !== proc) return;
      this.clearStallWatchdog();
      this.ptyProc = null;
      const signalled = (signal ?? 0) > 0;
      const code = signalled && exitCode === 0 ? 128 + (signal ?? 0) : exitCode;
      // Codex ended with an error of its own before it reported a turn: the instruction did not run.
      const failedAlone = code !== 0 && !signalled && this.interruptedProc !== proc && this.useJson;
      this.settleLaunch(failedAlone ? "release" : "unknown");
      if (!this.terminalEventSeen && this.interruptedProc === proc) {
        this.reportInterrupt("interrupt");
      } else if (!this.terminalEventSeen) {
        const authFailure = detectAuthFailure(this.lineBuffer);
        this.emit({
          type: "agent_failed",
          sessionId: this.sessionId,
          error:
            authFailure !== null
              ? authFailure.message
              : `codex exited with code ${code}`,
          ts: this.now(),
        });
        this.applyEvent("failed");
      }
      this.flushThreadWaiters(false);
      for (const handler of this.exitHandlers) handler(code);
    });

    this.armStallWatchdog();
  }

  private write(data: string): void {
    if (this.ptyProc === null) {
      throw new Error("codex session is not running");
    }
    if (!this.dataReceived) {
      this.writeQueue.push(data);
      return;
    }
    this.ptyProc.write(data);
  }

  private handleData(data: string): void {
    this.armStallWatchdog();
    if (!this.dataReceived) {
      this.dataReceived = true;
      if (this.writeQueue.length > 0 && this.ptyProc !== null) {
        const queued = this.writeQueue;
        this.writeQueue = [];
        for (const chunk of queued) this.ptyProc.write(chunk);
      }
    }
    this.lineBuffer += data;
    const lines = this.lineBuffer.split("\n");
    this.lineBuffer = lines.pop() ?? "";
    for (const line of lines) this.handleLine(line.replace(/\r$/, ""));
  }

  private handleLine(line: string): void {
    if (this.context === null) return;
    if (this.useJson) {
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        this.handleNonJsonLine(line);
        return;
      }
      const threadId = extractCodexThreadId(raw);
      if (threadId !== null) {
        this.threadId = threadId;
        this.flushThreadWaiters(true);
      }
      if (reportsCodexTurn(raw)) this.settleLaunch("delivered");
      for (const event of mapCodexJsonlEvent(raw, this.context)) {
        this.dispatchEvent(event);
      }
      return;
    }
    const result = parseTranscriptLine(line, this.context, this.transcriptState);
    this.transcriptState = result.state;
    for (const event of result.events) this.dispatchEvent(event);
  }

  private handleNonJsonLine(line: string): void {
    if (line.trim() === "") return;
    const authFailure = detectAuthFailure(line);
    if (authFailure !== null && this.context !== null) {
      this.dispatchEvent({
        type: "agent_failed",
        sessionId: this.context.sessionId,
        error: authFailure.message,
        ts: this.now(),
      });
    }
  }

  private dispatchEvent(event: NormalizedAgentEvent): void {
    if (
      this.interruptedProc !== null &&
      (event.type === "agent_completed" || event.type === "agent_failed")
    ) {
      // D10: after interrupt() a real exec answers with turn.completed or
      // turn.failed; neither means the task finished or failed.
      this.reportInterrupt("interrupt");
      return;
    }
    const validated = this.emit(event);
    switch (validated.type) {
      case "agent_completed":
        this.applyEvent("completed");
        this.scheduleAutoRelay();
        break;
      case "agent_failed":
        this.applyEvent("failed");
        break;
      case "approval_requested":
        this.applyEvent("decision_requested");
        break;
      default:
        break;
    }
    if (validated.type === "agent_completed" || validated.type === "agent_failed") {
      this.terminalEventSeen = true;
    }
  }

  private reportInterrupt(reason: AgentInterruptReason): void {
    if (this.interruptReported) return;
    this.interruptReported = true;
    this.terminalEventSeen = true;
    this.emit({
      type: "agent_interrupted",
      sessionId: this.sessionId,
      reason,
      ts: this.now(),
    });
  }

  private scheduleAutoRelay(): void {
    void this.ops.run(() => {
      if (!this.autoRelayArmed) {
        return;
      }
      try {
        if (this.launchNextWaiting()) this.autoRelayArmed = false;
      } catch (error) {
        this.warn(`queued instruction delivery failed: ${String(error)}`);
      }
    });
  }

  private applyEvent(event: AgentLifecycleEvent): void {
    try {
      this.state = transition(this.state, event);
    } catch {
      this.warn(
        `ignoring lifecycle event ${event} from state ${this.state} (out-of-order or terminal)`,
      );
    }
  }

  private emit(event: NormalizedAgentEvent): NormalizedAgentEvent {
    // Adapter-emitted and transcript-fallback events get the current turn id;
    // JSONL-mapped events already carry it (mapCodexJsonlEvent).
    const turnId = this.context?.turnId;
    const stamped =
      turnId !== undefined && event.turnId === undefined ? { ...event, turnId } : event;
    const parsed = NormalizedAgentEventSchema.parse(stamped);
    for (const handler of this.eventHandlers) {
      try {
        handler(parsed);
      } catch (error) {
        // A throwing subscriber must not break the PTY data callback.
        this.warn(`event handler failed: ${String(error)}`);
      }
    }
    return parsed;
  }

  private readStallMs(): number {
    const raw = process.env["JEVCODE_AGENT_STALL_MS"];
    if (raw === undefined || raw.trim() === "") {
      return 0;
    }
    const parsed = Number.parseInt(raw, 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  }

  private armStallWatchdog(): void {
    this.clearStallWatchdog();
    const stallMs = this.readStallMs();
    if (stallMs <= 0) {
      return;
    }
    this.stallNotified = false;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      if (this.ptyProc !== null && this.state === "running" && !this.stallNotified) {
        this.stallNotified = true;
        this.emit({
          type: "agent_waiting",
          sessionId: this.sessionId,
          ts: this.now(),
        });
        this.warn(
          `agent_waiting: no PTY output for ${stallMs}ms while the agent is running`,
        );
      }
    }, stallMs);
  }

  private clearStallWatchdog(): void {
    if (this.stallTimer !== null) {
      clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
  }
}

function resolveBinPath(binPath: string): string | null {
  if (binPath.includes("/") || existsSync(binPath)) {
    return existsSync(binPath) ? binPath : null;
  }
  for (const dir of (process.env["PATH"] ?? "").split(":")) {
    if (dir === "") continue;
    const candidate = join(dir, binPath);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}
