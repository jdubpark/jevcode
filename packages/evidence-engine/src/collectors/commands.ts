import type { EvidenceFact } from "@jevcode/contracts";

import { classifyDestructive } from "../destructive.js";
import {
  resolveCollectorConfig,
  sinkFacts,
  type CollectorContext,
  type CollectorOptions,
  type FactSink,
} from "../sink.js";

const DEFAULT_PROMPT_PATTERN = /^\s*[$>]\s+(?:\S+\s+)?\S/;

export function extractCommandLines(
  text: string,
  promptPattern: RegExp = DEFAULT_PROMPT_PATTERN,
): string[] {
  const commands: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (promptPattern.test(line)) {
      const command = line.replace(/^\s*[$>]\s+/, "").trim();
      if (command) commands.push(command);
    }
  }
  return commands;
}

export interface CommandCollectorOptions extends CollectorOptions {}

export interface CommandCollector {
  readonly sink: FactSink;
  readonly facts: readonly EvidenceFact[];
  // sourceCallId: the agent call that ran the command (command_completed.callId).
  // commandFailed: the agent program reports the command as failed, whatever its exit code.
  observe(command: string, exitCode: number, sourceCallId?: string, commandFailed?: true): EvidenceFact | null;
  observeAll(observations: readonly { command: string; exitCode: number }[]): EvidenceFact[];
}

export function createCommandCollector(
  repoPath: string,
  opts: CommandCollectorOptions = {},
): CommandCollector {
  const cfg = resolveCollectorConfig(repoPath, opts);
  const ctx: CollectorContext = cfg.ctx;

  return {
    sink: cfg.sink,
    get facts(): readonly EvidenceFact[] {
      return sinkFacts(cfg.sink);
    },
    observe(command: string, exitCode: number, sourceCallId?: string, commandFailed?: true): EvidenceFact | null {
      const trimmed = command.trim();
      if (!trimmed) return null;
      const fact: EvidenceFact = {
        type: "command_executed",
        repoId: ctx.repoId,
        sessionId: ctx.sessionId,
        command: trimmed,
        exitCode,
        ...(commandFailed ? { commandFailed } : {}),
        isDestructive: classifyDestructive(trimmed),
        ...(sourceCallId !== undefined && sourceCallId !== "" ? { sourceCallId } : {}),
        ts: cfg.now(),
      };
      cfg.sink.push(fact);
      return fact;
    },
    observeAll(
      observations: readonly { command: string; exitCode: number }[],
    ): EvidenceFact[] {
      const facts: EvidenceFact[] = [];
      for (const observation of observations) {
        const fact = this.observe(observation.command, observation.exitCode);
        if (fact) facts.push(fact);
      }
      return facts;
    },
  };
}
