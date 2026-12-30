# Jevcode MVP Engineering Specification

Status: v1 — ready for implementation
Audience: implementation agents, reviewers
Source: `jevcode_PRD.md`. This document resolves all of PRD §60 "Open Questions for the Specification Phase".

---

## 1. Scope

The MVP proves one claim (PRD §41):

> A developer can supervise a non-trivial coding-agent task more effectively through semantic generative UI than through the agent's raw CLI stream.

In scope:
- one coding agent (Codex), one repo at a time
- TypeScript/JavaScript-first analysis
- 11-component catalog
- Jev attention + projection passes with deterministic guardrails
- Decision interrupt/resume loop
- semantic review at completion
- terminal + raw diff escape hatches
- local-only telemetry
- read-only trace viewer (`docs/superpowers/specs/2026-09-28-trace-viewer-design.md`)
- Console-first workspace (Console, Brief and Map views), the Brief, and the codebase explainer (rule-based component map plus optional Claude Haiku descriptions, narrative and session story); details in `docs/superpowers/specs/2026-10-02-console-and-explainer-design.md`

Out of scope:
- Claude adapter (interface only)
- multi-agent
- LSP
- coverage/profiling/security scanners
- CI/PR integration
- personalization learning
- policy engine
- sandboxed execution
- semantic Git history UI
- replay UI polish

## 2. Architecture

### 2.1 Process model

```
Jevcode Desktop (Electron)
│
├── Main process
│   ├── AgentController          — spawn/manage Codex, PTY, interrupt/resume
│   ├── GitService               — status, diffs, session base commit
│   ├── FileWatcher              — chokidar, debounced, repo-scoped
│   ├── Storage                  — SQLite (WAL), event store + projections
│   ├── JevService               — model calls (typesafe Jev SDK), queue, degrade mode
│   ├── Pipeline                 — orchestration of evidence→semantic→Jev→UI
│   ├── ActionDispatcher         — allowlisted structured actions → agent/IPC
│   └── IPC                      — zod-validated channels to renderer
│
├── Analysis worker (worker_threads, 1+)
│   ├── Tree-sitter parsing      — changed files → symbol facts
│   ├── Diff analysis            — hunk classification (code/formatting/config)
│   ├── Dependency extraction    — package manifests, import edges
│   └── Test/build output parsing
│
└── Renderer (React, sandboxed)
    ├── App shell (stable chrome)
    ├── json-render Renderer + Jevcode registry
    ├── Component catalog (11 semantic components)
    ├── SurfaceManager (stability engine)
    └── xterm.js Terminal, diff2html CodeDiff, React Flow diagrams
```

### 2.2 Package layout (pnpm monorepo)

```
jevcode/
├── apps/desktop/                 Electron main / preload / renderer
├── apps/trace-viewer-dev/        Vite dev host that opens exported trace.json bundles
├── packages/
│   ├── contracts/                ALL shared TS types + zod schemas + IPC channel defs
│   ├── agent-core/               adapter interface, event normalizer, lifecycle
│   ├── agent-codex/              Codex CLI adapter
│   ├── evidence-engine/          collectors (git, fs, tree-sitter, deps, tests, commands)
│   ├── semantic-core/            ChangeUnit clustering, semantic graph, events
│   ├── jev-router/               Jev harness, guardrails, confidence policy, degrade router
│   ├── ui-compiler/              UIIntent → json-render spec compiler (pure, node+neutral)
│   ├── ui-catalog/               json-render catalog + React registry + 11 components
│   ├── storage/                  SQLite schema, event store, projections, queries
│   ├── telemetry/                local event schema + export
│   ├── codebase-map/             repo scan, import extraction, componentize, layoutMap, overview snapshot (core is React-free; node/ holds scan and worker)
│   └── trace-viewer/             read-only trace model (src/model, React-free) + viewer UI (src/ui)
├── evals/                        labeled fixtures + jev eval runner
├── fixtures/                     replay scenarios (oauth, rate-limit, schema, api-break, dep)
└── docs/
```

`contracts` is the parallelization keystone: UI, semantic, and Jev tracks all build against it from day one.

### 2.3 Contract-first rule

No package may depend on another package's internals. All cross-package communication goes through `contracts` types. IPC payloads, pipeline messages, fixture formats, and `json-render` prop schemas all live in `contracts` as zod schemas with derived TypeScript types. A breaking contract change is a PR-wide change.

## 3. Decision Register (answers PRD §60)

### 3.1 Agent integration

| Question | Decision |
|---|---|
| Which agent ships first? | **Codex** (`@openai/codex` CLI, ≥ 0.155). Claude adapter = interface + stub only. |
| What protocol? | Spawn `codex exec` (configurable subcommand) in a PTY, capture stdout/stderr, parse **structured JSONL events** when `--json`/`--output-format json` is available (verify in spike T2-1). Fallback: normalize from the human-readable transcript + evidence engine. |
| Which events are directly available? | Determined by T2-1 spike. Expected: turn start/end, message deltas, tool calls (read/write/exec), approval requests, agent finish. Mapping table is an artifact of the spike. |
| Which must be inferred? | Anything not in the structured stream: exact file edits (from git diff), test outcomes (from output parsing), dependency intent (from manifests + import edges). |
| How are approvals mapped? | **Verified by spike:** headless `codex exec` runs with approval_policy=Never — no interactive approval prompts exist. Declined commands surface as `command_execution` `status:"declined"` and map to `ApprovalRequested` events. The Decision flow covers cases the agent itself asks about plus declined-command surfacing. |
| Interrupt/resume? | **Verified by T2-1 spike (codex 0.155.1):** SIGINT does not pause-and-wait. It ends the current turn and the process exits 1 with no resume channel. Mid-run stdin is ignored. v0 mechanism: interrupt() ends the turn and **pauses** the session (resumable, never failed): the process's first terminal signal (`turn.completed`, `turn.failed` or exit) becomes one `agent_interrupted {reason: "interrupt"}` event and later ones are dropped. A steer records `agent_interrupted {reason: "steer"}` for the running turn before the relaunch. The session is `paused` only once Codex has reported this and the agent's last edits are read (§3.1b). Stopping a live session records `agent_interrupted {reason: "stop"}` and leaves it `paused`, with no `endedAt` and its execution claim kept (§3.1b). A user stop (`stopSession` with `teardown: false`) also keeps the session registered with its adapter, which holds the thread id, so Resume relaunches `codex exec resume <thread_id>`. A stop first reads the agent's last edits, for 5 s at most. After that the stopped session records nothing until Resume, an instruction or a decision answer reaches it. Closing the repo stops every session of that repo, on screen, in the background or still starting. That, the replay CLI and soak tear the session down (`teardown: true`, the default). A session stopped before its agent started has nothing to resume, so it is torn down too. The thread id lives only in memory, so a session stopped before an app restart cannot be resumed. Queued instructions/decisions are applied by relaunching `codex exec resume <thread_id>` as a new process and writing the structured text as its prompt. This is the "next natural boundary" fallback the spec anticipated, now the shipped path. The thread id (from `thread.started`) is exposed via `CodingAgentAdapter.getThreadId()` and surfaced on the desktop session state as `agentThreadId`. |
| Structured decision response format | A fixed markdown/YAML block appended as a user message (PRD §8 format): `decision:`, `evidence:`, `instruction:`. Deterministic serialization from `StructuredDecision` contract. Two deny semantics (OpenCode v2 pattern): `instruction` present = correction-with-feedback (model-visible). Absent = plain decline (serializer emits an explicit decline line). |

### 3.1a Durable instruction admission (OpenCode v2 pattern)

Agent instructions and decision answers are **admitted through a durable inbox**, not fire-and-forget stdin writes. Design borrowed from OpenCode v2's inbox/admission model (`session.inbox`):

- `AgentInstruction` carries `id` (admission id) and `mode`: `"steer"` = deliver immediately (for codex: end the turn and relaunch `codex exec resume <thread_id> "<text>"`). `"queue"` = hold and deliver one instruction per `resume()` or one auto-relay per `agent_completed` (cap 1 per completion to prevent loops).
- Admission is idempotent by instruction id: re-offering the same id is a no-op (safe reload). It adds no second run and no second user message to the trace.
- An instruction runs once. The inbox row is the only record of what still has to run: `pending` → `launching`, written right before the process that runs it starts → `delivered`, written when Codex reports the turn (its first `turn.*` event), on every path (steer, resume and auto-relay). Only a `pending` row is offered to the agent, and a launch that cannot claim the row does not happen. The row goes back to `pending` when the instruction certainly did not run: the process could not be created, or it exited by itself with an error before it reported the turn. When a process ends before that in any other way, or the app stops, the row stays `launching`, because it may or may not have run: nothing sends it again, and the window shows it as "May have run" until the person removes it. The first start of this version also puts there the rows that earlier versions left `pending` although a later turn started with the same text.
- Continue on a session that is not running stores the text first and resumes after that. Once it is stored the box is empty, so when the agent cannot be started, Continue again resumes with the stored instruction and adds no second one.
- Every resume and auto-relay runs the oldest `pending` row of the inbox, also one that the adapter never took, such as a steer that gave up waiting for Codex to report its thread. What was sent without an inbox row (review feedback) comes after the rows. The generic prompt "Continue the task." is used only when nothing waits.
- What becomes of one launch changes only the row of that launch. When a second steer replaces a launch before Codex reported its turn, the first may have run, and the second is the one being started, which cannot be removed.
- `sendInstruction` returns `"delivered" | "queued" | "declined"`. The desktop `InstructionRouter` persists every instruction to the `instruction_inbox` storage projection first, then offers it to the adapter. Pending instructions survive app restarts (`reloadPending` on boot and on session activation).
- The renderer gets the open instructions (those that wait and those that may have run) with `session:selected`, and each change to them as `agent:instructionState`. It can cancel one via `agent:cancelInstruction`.
- Per-session admission mutex (`SerialQueue`): sendInstruction/sendDecision/interrupt/resume/stop never interleave.

### 3.1b Execution claim, boot recovery, resume budget (OpenCode v2 pattern)

- `sessions.execution_claim_ts` is set at session start and released on terminal agent exit (write-ahead claim, OpenCode's `time_suspended`). `agent_started` is recorded once the agent's process exists. Each turn takes the claim again: on `agent_started` the session is `running`, holds the claim and has no `endedAt`, including the first turn and a turn started by a queued instruction.
- End of a turn: when the agent ends its turn (`agent_completed`, `agent_failed`, `agent_interrupted` after a Pause, or the exit of its process), the session stays `running` with `finishing: true` on `session:state` until the turn's last edits are read and collecting has stopped (§7). Only then is it stored and announced as `completed`, `failed` or `paused`, so an edit the user makes on the announcement is never taken for the agent's. A queued instruction that starts the next turn meanwhile keeps the session running. A stop, or quitting the app, stores the end the agent reported.
- Boot sweep: any session still `running`, any `starting` session that holds a claim (it crashed in its first turn; a draft session that never started holds none), and any stale `paused`/`waiting_decision` session with a claim older than 24h is marked `failed`. The sweep keeps a recent `paused` or `waiting_decision` session readable, but it cannot be continued after a restart: the Codex thread id lives only in memory (§3.1). `session:state` carries `resumable: false` for it, and the window offers New task in place of Continue, Resume and decision answers. `agent:sendInstruction` for it is refused with `SESSION_NOT_RUNNING` before anything is written to the inbox, and the text stays in the prompt box. A session whose Codex ended before it reported a thread, for example because its configuration is invalid, is treated the same way: `agent:resume` is refused and counts no attempt.
- Resume budget: `resume_attempts` counts resumes that follow a failure. A follow-up after a completed turn and Resume after the user's own Pause are not counted, and a completed turn sets the count back to 0. At ≥3 the session fails with "resume budget exhausted" (prevents crash-loops, as in OpenCode's resume counter), and `resumable` turns false one resume earlier, so the window never offers the Continue that would exhaust it. The `agent_failed` event is written to the event log before it is sent to the renderer.
- Draft session: opening a repository gives it one session with no task (`starting`, empty prompt, no claim). Opening the repository again reuses that session with the current commit and branch. `repo:listSessions` leaves it out until `session:start` stores a task on it, which also sets its `startedAt`. `session:new` (the sidebar's "+" and New task) shows it. `session:start` names the draft it starts, and a session that already has a task is refused. When the start fails, the session is a draft again while its task box is on screen, and `failed` when the person has moved on.
- PTY stall watchdog: `JEVCODE_AGENT_STALL_MS` (default 0 = off) emits an `agent_waiting` event when the agent produces no output while running.

### 3.1c Model & reasoning configuration (auto-selection policy)

In-app agent settings (persisted via storage preferences): `agent.model` (`"auto"` or a concrete model id from the catalog), `agent.reasoningEffort` (`"auto" | "low" | "medium" | "high" | "xhigh"`), `agent.usageBudgetFraction` (0..1, or unknown). Env overrides: `JEVCODE_CODEX_MODEL`, `JEVCODE_CODEX_REASONING_EFFORT`, `JEVCODE_USAGE_BUDGET`.

Precedence at session start: explicit session input → env override → auto policy. The auto policy (TypeSafe composite-scoring pattern: Jev scores dimensions, deterministic code combines):

- Jev Scores (one batched request, 3 Score questions): `prompt_complexity` and `topic_risk` (docs/tests < feature < bugfix/refactor < perf/concurrency < auth/security/migrations/infra). `work_complexity` (single file < small feature < large feature < architecture/repository-wide).
- Deterministic `combinePolicy`: `complexity = 0.4·work + 0.35·topic + 0.25·prompt`. Budget `< 0.2` → economy. `0.2–0.6` → premium iff complexity ≥ 0.7, else standard. `≥ 0.6` → premium iff complexity ≥ 0.5, else standard. Unknown budget treated as 0.4 (conservative). Large expected context (≥32k tokens estimate from `⌊prompt/4⌋ + fileCount×300`) forces premium for prompt-caching benefit.
- Effort from tier + complexity: economy→low (medium ≥0.6), standard→medium (high ≥0.6), premium→high (xhigh ≥0.75 or top topic-risk level).
- Degrade fallback (no key/offline): keyword + prompt-length + file-count heuristics, confidence 0.6, flagged `[heuristic]`.
- Result persisted as `model_selected` telemetry (modelId, tier, effort, confidence, rationale, context estimate) and shown in the session log line. Catalog: `DEFAULT_MODEL_CATALOG` = economy `gpt-5.6-mini`, standard `gpt-5.6-sol`, premium `gpt-5.6-luna` (overridable).

### 3.2 Repository intelligence

| Question | Decision |
|---|---|
| Tree-sitter only or LSP from v0? | **Tree-sitter only.** Grammars: `typescript`, `tsx`, `javascript` (+ `json` for manifests) in v0. Parser registry makes adding Python/Go later a config change. |
| Symbol identity across edits? | `SymbolId = relativePath + "#" + name + "(" + kind + ")@" + sha1(signatureText)`. Same name+kind with changed hash ⇒ "modified". Present in base parse but absent in new ⇒ "removed". Inverse ⇒ "added". |
| How are semantic changes grouped? | Deterministic clustering (see §6). Jev labels/ranks clusters but never creates or splits them. |
| Re-index frequency? | Incremental on file-write events (300ms debounce per file). Full re-index of repo on open (background, ≤60s for 10k files) and on session start against base commit. |

### 3.3 Jev

| Question | Decision |
|---|---|
| Runtime | **TypeSafe API** (System One models — Jev) via the official JS SDK (`typesafe` npm package) or HTTP API. All Jev passes decompose into `Choice` / `Noul` / `Score` primitives asked over the same state in one batched request per pass. The model's calibrated probabilities ARE the `probabilities`/`confidence` in `JevResult`. `JevClient` isolates the provider. The degrade router is the no-key/offline path. |
| Exact question schemas | Defined in §8. Two passes only: Attention (Pass A), Projection (Pass B). No ad-hoc questions in v0. |
| Single or parallel calls? | One batched call per Pass A flush (≤8 candidate units). Pass B: one call per surfaced unit, ≤4 in flight. |
| Deterministic overrides | Guardrail rules in §8.3 are evaluated before and after Jev. They clamp or replace Jev outputs. They cannot be overridden by the model. |
| Confidence thresholds | `≥0.90` autonomous render. `≥0.70` conservative render (more evidence, lower density). `≥0.50` generic semantic summary + System-2 request. `<0.50` suppress/defer. Per-category overrides allowed. |
| Retry behavior | One retry on schema/validation failure, then deterministic defaults. No retries on policy outputs. |
| Offline/degraded | Degrade router (deterministic heuristic maps evidence types → category/importance/representation) with `confidence=0.6` flagged as "heuristic" in the UI and in `jev_decisions`. This is also the fixture/demo path. |

### 3.4 UI

| Question | Decision |
|---|---|
| Exact initial catalog | 11 components (§9). P0: `ChangeOverview`, `Decision`, `CodeDiff`, `Terminal`, `TestMatrix`, `FailureAnalysis`. P1: `BehaviorDelta`, `ArchitectureDelta`, `SchemaDelta`, `DependencyDelta`, `ExecutionTimeline`. |
| Diagram library | **React Flow** (`@xyflow/react`) for `ArchitectureDelta` and `DependencyDelta` node/edge graphs. Custom table layout for `SchemaDelta`. No general diagram generation. |
| Diff library | **diff2html** (`diff2html`/`diff2html-ui`) for `CodeDiff`. xterm.js for `Terminal`. |
| Layout stability | Enforced by `SurfaceManager` (§9.6): minimum surface lifetime 8s, interaction lock, patch-streaming updates, pinning, expansion-state preservation, no auto-hide of user-opened raw views. |
| Nested views | Single generative workspace + drilldown as inline expansion (progressive disclosure per PRD §6.6). No nested modal stacks in v0. |

### 3.5 State

| Question | Decision |
|---|---|
| Event-sourced graph? | **Yes.** All pipeline facts and mutations append to a `events` table. Semantic graph and UI state are projections rebuilt on boot. Enables replay (§PRD 38) and audit without extra machinery. |
| UI snapshots | Every emitted `json-render` spec is persisted with its `UIIntent` and Jev decisions (`ui_snapshots`), keyed by session and semantic event. |
| Task replay | Replay = re-feed stored events through the pipeline with Jev in playback mode (fixtures/replay runner). v0 ships replay as internal tooling, not polished UI. |

### 3.6 Performance

| Question | Decision |
|---|---|
| File edit → semantic surface | SLOs in §13: evidence ≤2s p50, semantic flush ≤5s, Phase A skeleton ≤100ms, full surface ≤1s after Jev. |
| Indexing overhead | Analysis worker only. Renderer never blocks. Target ≤10% sustained CPU during indexing. |
| Burst batching | 500ms window, cap 25 facts/batch. Same-file facts merge (latest wins). Agent events never merged, ring-buffered (100k) into terminal scrollback. |

### 3.7 Security

| Question | Decision |
|---|---|
| Agent process permissions | Runs as the user's own account, cwd pinned to the opened repo root. No sandboxing in v0 (explicit non-goal). |
| Shell approval model | Agent-initiated destructive commands (see §8.3.1) trigger a required Decision before execution is confirmed to the agent, only when the agent asks for approval. Jevcode does not intercept arbitrary PTY commands in v0. |
| Renderer sandboxing | `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`. Preload exposes only `window.jevcode` with the allowlisted API. |
| Secrets handling | Redaction pipeline before any repo content reaches Jev/System-2 context (pattern set + .env exclusion). Terminal output is never sent to model context unless explicitly invoked by an action. The explainer adds an outbound path to Claude Haiku 4.5 (repo metadata, and README text and session text after secret redaction, only with a key and the "Explain with a model" setting on); see §12. API keys can be saved on the Settings page; they are encrypted with Electron `safeStorage` (the OS keychain) into `<userData>/secrets.json` (mode 0600). A saved key wins over the environment; the window only ever sees whether a key is set, its source and its last four characters. |
| Model-context redaction | Same pipeline. Redacted spans replaced with `[REDACTED:<kind>]`, counts logged to telemetry. |
| Stored records | Every agent event, command output, evidence fact and decision that is ingested passes one door (`redactRecord`), which redacts each string before the record is stored, shown or sent to a provider. What is built from records (change units, validations, surfaces) is therefore redacted as well. The raw event stays in memory only for reading test counts from its output and for telling commands apart (`commandId`, §4.1). Failure messages are read from the redacted output, and test results pass the same door. The task (`sessions.prompt`), queued instructions (`instruction_inbox.text`) and the answers to decisions stay as the user typed them, because the agent has to receive them; the task is redacted before a model-selection or Jev request. Rows that an earlier version stored are not rewritten. |
| Stored diffs | `git_hunk.diff.text` is redacted before it is stored. Files named `.env*`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `id_ecdsa*` or `id_dsa*` (except `*.pub`), `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `.npmrc`, `.netrc`, `.pgpass`, `.pypirc` or `credentials` are withheld (`withheld: "secret_path"`, no text). In every other file, lines are classified first: `---`/`+++` are headers only between `diff --git` and the first `@@`, and inside a hunk each line is classified by its first character and counted against the `@@` header's line counts, so a removed `-- password=…` line is content. Header lines, the `@@ … @@` part of hunk headers, `Binary files … differ` and `\ No newline at end of file` are kept verbatim; the function heading git appends after `@@ … @@` is file text and is redacted. Each PEM private-key block (from a `-----BEGIN … PRIVATE KEY-----` line through its `-----END … PRIVATE KEY-----` line, or to the end of its hunk) becomes one `[REDACTED:private_key]` line behind the BEGIN line's diff prefix; certificates and public keys are kept. Every other hunk line is redacted after its diff prefix (`+`, `-` or space), and a secret value that goes on for several lines is hidden to its end, in the old and the new file separately. The text is capped at 32 KiB, cut before the `@@` header of the first hunk that would overflow (`truncated: true`). `hash` and `bytes` describe the raw diff; `redactions` counts the replacements in the stored text, one per key block. The store itself is owner-only (§11). |

## 4. Shared Contracts (`packages/contracts`)

All types below are zod schemas with derived TS types. Field names are wire-stable within MVP.

### 4.1 Normalized agent events (PRD §12, extended)

```ts
// Every variant also carries turnId?: string   // optional; minted by the adapter once per agent process
type NormalizedAgentEvent =
  | { type: "agent_started"; sessionId: string; prompt: string; ts: string }
  | { type: "agent_message"; sessionId: string; role: "assistant" | "user"; text: string; ts: string }
  | { type: "agent_reasoning"; sessionId: string; callId?: string; text: string; ts: string }   // optional variant; model reasoning, never a message
  | { type: "tool_started"; sessionId: string; callId?: string; tool: string; input: string; ts: string }
  | { type: "tool_completed"; sessionId: string; callId?: string; tool: string; output: string; ts: string }
  | { type: "command_started"; sessionId: string; callId?: string; command: string; commandId?: string; ts: string }
  | { type: "command_completed"; sessionId: string; callId?: string; command: string; commandId?: string; exitCode: number; commandFailed?: true; stdout: string; stderr: string; ts: string }
  | { type: "file_read"; sessionId: string; path: string; ts: string }
  | { type: "file_changed"; sessionId: string; callId?: string; path: string; ts: string }            // claim; evidence engine confirms
  | { type: "approval_requested"; sessionId: string; callId?: string; command: string; commandId?: string; rationale: string; ts: string }
  | { type: "test_started"; sessionId: string; command: string; commandId?: string; ts: string }
  | { type: "test_completed"; sessionId: string; command: string; commandId?: string; exitCode: number; ts: string }
  | { type: "agent_waiting"; sessionId: string; ts: string }
  | { type: "agent_completed"; sessionId: string; ts: string }
  | { type: "agent_failed"; sessionId: string; error: string; ts: string }
  | { type: "agent_interrupted"; sessionId: string; reason: "interrupt" | "steer" | "stop"; ts: string };   // optional variant; the session pauses, never fails

// callId?: string   // optional; `${turnId}:${item.id}` for Codex, shared by a call's start and completion
// commandId?: string   // optional; which command of the session this is, see below
```

`commandId` says which records are about the same command. The runtime gives each distinct command text of a session a random id at the ingestion door, before redaction, because redaction can make two commands read the same (`DB_PASSWORD=… pytest a.py` and `DB_PASSWORD=… pytest b.py`). The text it compares is the whole command, trimmed at the ends; a session runs its commands in one folder. The text stays in memory, and only the id is stored. The id alone decides whether two test runs ran the same command. Rows that an earlier version stored have none and are compared by their stored text.

Two more row types are written by the explainer stage into the event store (not by an agent adapter) and read by the trace viewer: `overview_snapshot` (the codebase map snapshot, at most 512 KB per row) and `explainer` (narrator output: session story, whys, highlights). Their schemas are in `packages/contracts/src/overview.ts`; see the console spec §5.

### 4.2 Evidence facts

```ts
type EvidenceFact =
  | { type: "git_hunk"; repoId: string; sessionId: string; file: string; added: number; removed: number;
      sessionTotal?: { added: number; removed: number };   // from the session's base commit, when the turn starts at a later one
      isFormattingOnly: boolean; isConfigOnly: boolean; isLockfile: boolean;
      diff?: GitHunkDiff;                 // optional
      ts: string }
  | { type: "file_changed"; repoId: string; sessionId: string; path: string; kind: "added" | "modified" | "deleted"; ts: string }
  | { type: "symbol_delta"; repoId: string; sessionId: string; path: string;
      added: SymbolInfo[]; removed: SymbolInfo[]; modified: SymbolInfo[]; ts: string }
  | { type: "dependency_change"; repoId: string; sessionId: string; manifest: string;
      added: { name: string; version: string }[]; removed: { name: string; version: string }[]; ts: string }
  | { type: "test_result"; repoId: string; sessionId: string; runner: string; command: string; commandId?: string;
      passed: number; failed: number; skipped: number; failures: TestFailure[];
      exitCode?: number;                  // optional; the command's exit code when known
      commandFailed?: true;               // the agent program reported the command as failed
      sourceCallId?: string;              // optional; callId of the agent command that produced it
      ts: string }
  | { type: "command_executed"; repoId: string; sessionId: string; command: string; commandId?: string; exitCode: number;
      commandFailed?: true; isDestructive: boolean;
      sourceCallId?: string;              // optional
      ts: string }
  | { type: "revert_detected"; repoId: string; sessionId: string; files: string[]; ts: string };

type SymbolInfo = { name: string; kind: "function" | "class" | "method" | "interface" | "type" | "variable" | "import" | "export";
  signature: string; startLine: number; endLine: number };
type TestFailure = { file: string; testName: string; message: string };
type GitHunkDiff = {
  hash: string;                           // first 16 hex chars of sha256 over the raw diff (change key)
  bytes: number;                          // UTF-8 bytes of the raw diff
  text?: string;                          // redacted unified diff, capped at 32 KiB; absent when withheld
  truncated: boolean;                     // text was cut at the last "@@" hunk boundary
  redactions: number;
  withheld?: "secret_path" | "not_captured";
};
```

### 4.3 Semantic objects (PRD §9, §55)

```ts
type SemanticEventKind =
  | "behavior_change" | "architecture_change" | "api_change" | "schema_change"
  | "dependency_change" | "security_change" | "test_result" | "failure"
  | "decision_candidate" | "implementation_change";

interface SemanticEvent {
  id: string; sessionId: string; kind: SemanticEventKind;
  summary: string;                        // deterministic or Jev-written
  changeUnitId?: string;                  // may be unassigned briefly
  evidence: EvidenceRef[]; files: string[]; symbols: string[];
  createdAt: string;
}

interface ChangeUnit {
  id: string; sessionId: string;
  title: string; intent?: string;
  category: ChangeCategory;               // PRD §9 union
  status: "detected" | "in_progress" | "validated" | "failed" | "reverted" | "superseded";
  behaviorBefore?: string; behaviorAfter?: string;
  files: string[]; symbols: SymbolRef[];
  interfacesChanged: InterfaceChange[]; schemaChanges: SchemaChange[]; dependencyChanges: DependencyChange[];
  relatedDecisions: string[]; validationResults: string[];
  blastRadius?: { affectedFiles: number; affectedSymbols: number; affectedTests: number; scope: "local" | "module" | "subsystem" | "repository" };
  importance?: number; relevance?: number; interruption?: number; uncertainty?: number; mentalModelChange?: number;
  evidence: string[];                     // fact ids (fact_…), plus validation and semantic-event ids
  agentCallIds?: string[];                // optional; agent call ids joined to this unit, sorted
  createdAt: string; updatedAt: string;
}

interface Decision {
  id: string; sessionId: string; title: string; context: string;
  severity: "optional" | "recommended" | "required";
  options: DecisionOption[];
  affectedChangeUnits: string[]; evidence: string[];
  status: "open" | "answered" | "delegated" | "expired";
  answer?: StructuredDecision;
  ts?: string;                            // optional; source time of the latest status transition
}

interface StructuredDecision {
  decisionId: string;
  decision: Record<string, string>;       // key = decision key, value = chosen option id
  evidence: string[];                     // evidence refs
  instruction: string;                    // serialized for agent consumption
}
```

### 4.4 Jev results (PRD §14, §15, §55)

```ts
interface AttentionDecision {
  shouldSurface: boolean;
  importance: number; relevance: number; interruption: number;      // 0..1
  mentalModelChange: number;                                        // 0..1
  semanticCategory: SemanticEventKind;
  scope: "local" | "module" | "subsystem" | "repository";
  humanDecision: "none" | "optional" | "recommended" | "required";
  needsSystem2: boolean;
  confidence: number;                                               // 0..1
  probabilities: Record<string, number>;                            // calibrated dist over categories
}

interface UIIntent {
  attention: "background" | "surface" | "highlight" | "interrupt";
  subject: "behavior" | "architecture" | "code" | "schema" | "api" | "dependency" | "tests" | "decision" | "security" | "performance";
  representation: "summary" | "before_after" | "diff" | "diagram" | "table" | "graph" | "decision" | "failure" | "timeline";
  density: "compact" | "normal" | "detailed" | "expert";
  confidence: number;
  showEvidence: boolean; showCode: boolean;
  secondaryViews: string[];              // component names, e.g. ["CodeDiff", "ExecutionTimeline"]
  renderMode: "autonomous" | "conservative" | "generic" | "suppressed";
}
```

### 4.5 IPC channels (main ↔ renderer)

```
→ main: repo:open, repo:close, session:start, session:stop,
        agent:interrupt, agent:resume, agent:sendInstruction,
        agent:cancelInstruction, action:invoke (whitelisted action payloads),
        terminal:input, terminal:resize, surface:pin, surface:dismiss,
        telemetry:flush,
        trace:listSessions, trace:rows, trace:payloads (read-only; query_only reader; see the trace viewer design spec),
        overview:rescan (rebuild the codebase map for the open repo; console spec §6),
        secrets:status, secrets:set, secrets:remove, secrets:test (main window only)
← renderer: repo:opened, session:selected, session:state, agent:event, agent:state,
        agent:instructionState, semantic:update, changeunit:upsert,
        decision:open, decision:resolved, validation:update, ui:spec (full),
        ui:specPatch (streamed), terminal:data, terminal:scrollback,
        jev:debug, telemetry:ack,
        trace:rowsAvailable (push hint that new trace rows are stored; the viewer then polls `trace:rows`),
        secrets:updated (key statuses changed; never carries a key value)
```

Every payload is zod-validated in both directions. Unknown channels are rejected.

The session on screen has one owner. `session:selected` names it and is sent only for an explicit choice: opening a repository, a session or a new task, or clicking a notification. The latest choice wins, also over a repository that is still being read. `session:state` reports the state of any session, on screen or not, and never selects one. The payload of `session:selected` is everything the window needs to draw the session: its state and its open instructions (`pending`). Later `session:state` and `agent:instructionState` pushes update it.

## 5. Event Pipeline (PRD §33, concretized)

```
Agent events ─┐
File watcher ─┤
Git service ──┼─→ Normalize → EvidenceFacts (append to event store)
Test parsing ─┤
                              │ debounce+batch (500ms, ≤25, same-file merge)
                              ▼
                        Semantic Engine
                        ├── attach facts to existing ChangeUnits (connectivity)
                        ├── cluster unattached facts into candidate units
                        └── update graph + semantic events
                              │
                              ▼
                        Jev Pass A (batched, ≤8 units)
                        ├── guardrail pre-clamps (destructive/security/schema/API)
                        ├── suppress → log only
                        └── surface →
                              ▼
                        Jev Pass B (per unit)
                              │
                              ▼
                        UI Compiler → json-render spec
                              │
                              ▼
                        Renderer (Phase A skeleton → Phase B full → Phase C stream)
```

Ordering and idempotency guarantees:

- Every fact carries a `sessionId` and a monotonically increasing sequence. Projections tolerate duplicates (idempotent upsert by `factId`).
- Facts referencing a `path` are applied in sequence order. Concurrent edits to one file collapse to the latest within a batch.
- Semantic projection is a pure function of (base parse, ordered facts), so it is replayable.
- Jev calls are async and unordered-safe: results apply by `changeUnitId` + `decisionVersion`. Stale results (older version) are discarded.

## 6. Semantic Engine (`packages/semantic-core`)

### 6.1 ChangeUnit clustering (deterministic)

Input: ordered `EvidenceFact`s for a session. Output: `ChangeUnit` upserts.

1. **Idle split.** Facts with >120s gap between consecutive facts begin a new temporal bucket.
2. **Connectivity graph.** Within a bucket, build a graph over files:
   - edge (a,b) if a and b appear in the same `git_hunk` batch (diff snapshot) — weight 1.
   - edge (a,b) if a symbol in a is imported/exported by b — weight 0.8.
   - edge (a,b) if a and b changed within the same 500ms batch window — weight 0.5.
3. **Components.** Connected components = candidate ChangeUnits (min size: 1 file or 1 non-trivial fact).
4. **Attachment.** A new fact attaches to the most-connected existing unit (≥1 edge). Otherwise it starts a new candidate.
5. **Merge/supersede.** If a later bucket's component is >50% connected to an existing unit, merge. `revert_detected` facts set units to `reverted`. Git-reset detection sets `superseded`.
6. **Deterministic summary.** Title = "Changed N files: <top-3 files>" (placeholder). Jev Pass A replaces title/category/intent. On Jev failure the placeholder stands.

Rationale: clustering is pure structure. Jev supplies semantics. Property tests: clustering is invariant to fact reordering within a bucket and to bucket-level shuffling.

### 6.2 Semantic graph

Node types: `Task`, `ChangeUnit`, `File`, `Symbol`, `Dependency`, `Decision`, `Validation`, `Failure`, `Command`, `AgentEvent`. Edge types per PRD §10. Stored as projection tables (`graph_nodes`, `graph_edges`) rebuilt from events on boot. The graph is the query substrate for `BlastRadius` and drilldown. V0 ships no interactive graph UI beyond `ArchitectureDelta`.

### 6.3 Validation / Failure extraction

- `test_result` facts → `Validation` rows keyed by `runner+commandId+ts` (`command` in place of a missing id), plus `Failure` rows per failing test.
- A run is failed, passed or skipped (`testRunOutcome` in contracts), and storage, clustering and the trace viewer use that one rule. It failed when a test failed, when it lists a failure, or when its command failed: the agent program reported it as failed (`commandFailed`), or it exited with a known non-zero code. Either wins over counts that pass. It is skipped when it ran no test. A skipped run reaches no unit, so it neither clears a failure nor validates anything.
- A test command that failed without printing a result is a failed run that reported no test (`testRunStopped`), for example because its configuration does not load. It takes the place of an earlier pass of the command, and never of failing tests that an earlier run named (`replacesTestRun`). No number of failing tests is stored or shown for it.
- Run attachment works per idle bucket and compares 500ms batch windows, not sequence numbers, so reordering facts within a bucket changes nothing (§6.1). Runs are taken in window order, and every run in a window is decided from earlier windows only.
  - Every run that ran a test, passing or failing, reaches the units with a file changed in its range. Failing runs are scoped the same way as passing ones.
  - If the run's command (the trimmed command string) already ran earlier in the bucket, the range is the windows after the previous run of any command, up to and including the run's own window.
  - On the command's first run in the bucket, the range starts after the last run that came before the most recent change. With edits since the previous run, that is the same range. With no edits since, it is the batch the previous run covered, so a second command run right after the first reaches what the first reached, not nothing and not the whole bucket.
  - A change in the run's own window counts whatever its order inside the window.
  - A failing run whose range has no change (a rerun with no edit since the previous run) reaches the batch the previous run covered, so a red run always reaches a unit.
  - A passing run also reaches every unit with a failure that it clears (below), in this bucket or an earlier one, including a unit that only a failure created. A failure wins over a pass in the same window. A failing run's failure hosts (below) count as attached to it. This covers red to green (the failing test unit gets the passing run, though only the source file changed) and a flaky rerun with no edit (the pass reaches the units the failure reached, once).
  - A unit outside the range and not left failed keeps its earlier runs and does not receive the new one.
- A unit with attached runs is `failed` while a failure stands and `validated` otherwise. A failure stands until the same command (`commandId`, §4.1) settles with a pass in which tests ran. A different command never clears it, whatever files it names, and neither does an edit. Accepting the changes in a review does not change a unit's status. A superseded or reverted unit keeps that status.
- The completion review and the session story list the last run of each command by one rule (`lastTestRuns`): a run that executed no test never replaces an earlier result of its command.
- Failing tests attach to ChangeUnits via: (a) failing test file in the unit's file set, and (b) test name mentioning a unit symbol.
- Build/lint output parsed with the same pattern (`build_result` facts) for typecheck/lint rows in `TestMatrix`.

## 7. Evidence Engine (`packages/evidence-engine`)

| Collector | Input | Output facts | Notes |
|---|---|---|---|
| GitCollector | `git status/diff` against HEAD at the start of the turn, plus the files of commits made since | `git_hunk` (per file, classified formatting-only/config/lockfile) | Classifier: whitespace-only hunk detection + path heuristics (`*.lock`, `package-lock.json`, `.prettierrc`, etc.). Collecting follows the agent's turns: each turn starts with a baseline, which notes the changes that exist already and reports none of them, and collecting stops once the turn has ended and its last edits are read, which is when the end is announced (§3.1b). What the user changes between turns is therefore never reported. The agent starts after the baseline. A failed read is tried again, up to three reads and 10 s in total. When none succeeds the agent starts anyway, no later read is taken as a baseline, every change is reported, and the session says that the user's earlier edits may be among them (`baselineMissing` on `session:state`, kept as an `evidence_baseline_missing` telemetry row). A turn that starts from a queued message right after the last one continues without a new baseline. Emits a file only when its content changes; a file that leaves and re-enters `git status` emits again. `diff` holds `{hash, bytes, text?, truncated, redactions, withheld?}` from an injected `prepareDiff`; the default stores no text (`withheld: "not_captured"`), the desktop policy is in §3.7. The counts and the diff of a fact start at the turn's HEAD, so they show what the agent changed in that turn. When that is not the commit the session started at, `sessionTotal` counts the file from there. The trace viewer's totals of a file, a change and a session use it, take only a file's last hunk, and so agree with Show exact diff also after the agent commits. |
| FileWatcher | chokidar on repo root | `file_changed` | 300ms debounce, ignores `.git`, `node_modules` and what Git ignores (untracked files that match an ignore rule are not opened or reported), does not follow links, drop policy merges same-file |
| SymbolCollector (worker) | tree-sitter parse of changed files | `symbol_delta` | vs. base parse snapshot, signature hash identity |
| DependencyCollector | `package.json` (+ `pnpm-lock.yaml`/`yarn.lock`/`package-lock.json` for resolution) | `dependency_change` | lockfile-only changes → still emit, guardrail suppresses UI |
| TestCollector | PTY + command log parsing (vitest/jest/pytest/go test formats) | `test_result` | regex suite v0, runner registry for extension; adds up every summary of every runner in the output (`runner` lists them), reads `pnpm -r` output per package, counts a suite that cannot load as one failure; the summary decides the counts, and a heading never raises them; the raw output gives the counts only, and the failures are read from it after each package's whole output is redacted; `go test` without `-v` lists no passed test, so a passed package counts as one; `exitCode` = the call's exit code when known, and `commandFailed` when the agent program reported the call as failed; a test command that failed without a result gives a fact with every count at zero, where a test command is one that the trace viewer's `commandKind` knows or one that gave a result earlier in the session; `sourceCallId` = the agent call's `callId` |
| CommandCollector | PTY log | `command_executed` | destructive classifier (§8.3.1); `sourceCallId` = the agent call's `callId` |
| RevertDetector | reflog entries added during the session | `revert_detected` | A reset, or a checkout of a commit, that left commits behind. Lists the files of those commits that are gone from the folder. One fact per entry |

All collectors emit into the event store. None talk to the renderer directly. Each collector pushes every fact into its sink exactly once; callers must not push the returned facts again.

## 8. Jev Harness (`packages/jev-router`)

### 8.1 Client interface

```ts
interface JevClient {
  attention(batch: AttentionInput[]): Promise<JevResult<AttentionDecision>[]>;
  project(input: ProjectionInput): Promise<JevResult<UIIntent>>;
  health(): Promise<"ok" | "degraded">;
}
```

Implementations: `TypeSafeClient` (official JS SDK. Batched `Choice`/`Noul`/`Score` questions. Per-answer probabilities → `probabilities`. Distribution concentration → `confidence`. Key via `TYPESAFE_API_KEY` env), `DegradeClient` (heuristic, always `confidence=0.6`, flagged). Selection: env config. Auto-degrade on failure, offline, or a missing key.

### 8.2 Question decomposition (exact, TypeSafe primitives)

All questions use TypeSafe primitives per the TypeSafe skill guidance: `Choice` (one of a defined set), `Noul` (probability of a condition holding), `Score` (degree on described levels). All Pass A questions for a batch are sent as one request over the same state. TypeSafe evaluates them in parallel.

Pass A, per candidate unit (state = unit summary + evidence hints):

- `should_surface` — Noul: "This change deserves a developer-visible surface."
- `semantic_category` — Choice over the 11 `SemanticEventKind` values.
- `importance` — Score over described levels (negligible / minor / moderate / major / critical): "How consequential is this change to the software?"
- `relevance` — Score: "How useful is it for the developer to see this change at the current moment?"
- `interruption` — Score: "Should the agent stop and request human judgment?"
- `mental_model_change` — Score: "How much must a competent developer's conceptual model of the system change because of this?"
- `scope` — Choice: local / module / subsystem / repository.
- `human_decision` — Choice: none / optional / recommended / required.
- `needs_system2` — Noul: "Deeper System-2 analysis is worthwhile here."

Pass B, per surfaced unit: `representation` (Choice over the 9 representations), `attention` (Choice), `density` (Choice), `show_evidence` (Noul), `show_code` (Noul), `secondary_views` (one Noul per catalog component, ≤3 true).

Input state per unit (identical across passes): title placeholder, category hints from evidence types, and the file set (≤40 paths). Plus symbol names (≤60), dependency deltas, and diff stats (added/removed lines, isFormattingOnly). Plus affected test outcomes, related decision presence, and the task prompt (truncated 4k chars).

Prompt policy: the system prompt states the Jevcode catalog, the triad (importance/relevance/interruption) definitions from PRD §17, and the mental-model-delta definition (PRD §2.6). Examples from PRD §34 go verbatim as few-shot context in the state.

Mapping to `JevResult`: `Score` level position maps linearly to 0..1 (levels evenly spaced). `Choice` answer distribution → `probabilities`. Concentration of the chosen answer → `confidence`. `Noul` probability → boolean (≥0.5) plus its probability as `confidence`.

### 8.3 Deterministic guardrails (evaluated before and after Jev. They cannot be overridden)

1. **Destructive**: `command_executed.isDestructive` (pattern list: `rm -rf`, `git push --force`, `git reset --hard`, `DROP TABLE`, `TRUNCATE`, `DELETE FROM`, `db:reset`, migration down). This forces `shouldSurface=true`, `humanDecision="required"`, and `interruption≥0.9`.
2. **Security**: files matching auth/permission path patterns (`auth/`, `session/`, `token`, `oauth`, `.env`, `permissions`, `access control`) → `shouldSurface=true`, `semanticCategory="security_change"`.
3. **Schema**: migration/schema files (`migrations/`, `prisma/`, `schema.sql`, `*.prisma`) → surface floor.
4. **API**: changed files exporting symbols that are imported outside their module (public export heuristic) → surface floor, `api_change` candidate.
5. **Suppress**: formatting-only diffs, lockfile-only changes, and test_result with `failed=0` when user setting `auto_collapse_passing_tests` is on.
5a. **Noise triad cap** (extension, live-calibrated): for suppressed formatting/lockfile units, cap importance ≤0.05, relevance ≤0.05, interruption ≤0.02, and mental_model_change ≤0.05. Jev batched calls otherwise over-rate noise units that carry `formatting_only`/`lockfile_only` flags.
6. **Interrupt floor**: any decision with `humanDecision="required"` gets `interruption = max(interruption, 0.8)`.
6a. **Decision presence floor** (extension, live-calibrated): units with pending `decisionIds` get importance ≥0.85, relevance ≥0.85, interruption ≥0.6. A pending human decision is important regardless of model scoring.
7. **Relevant-now floor**: units with status `failed` are always relevant (never background).

### 8.4 Confidence policy (pure function)

`renderPolicy(jev: JevResult<UIIntent>): RenderMode` per PRD §16 thresholds, plus: `attention === "interrupt"` always renders. `renderMode="conservative"` sets `density−1` level and forces `showEvidence=true`.

### 8.5 Jev decision logging

Every call result is stored (`jev_decisions`: inputs hash, outputs, confidence, probabilities, latency, client kind, guardrail clamps applied). Debug panel (`Cmd/Ctrl+Shift+J` overlay) shows the last 50 per session. This satisfies PRD §59.17 and enables calibration (§14). Each log carries `pass`: `"A"` for attention, including guardrail suppressions, and `"B"` for projection. A unit suppressed by a guardrail is logged with the client's real `clientKind` and confidence, the guardrail's clamps, and `output.guardrailSuppression: true`.

## 9. UI Compiler and Component Catalog (`packages/ui-compiler`, `packages/ui-catalog`)

### 9.1 Compiler

`compileUI(intent: UIIntent, payload: CompilePayload): JsonRenderSpec` — a pure function (unit-testable, no network, no React import). Maps `intent.representation` to a root component. Binds payload data into props. Emits secondary views as sibling surfaces. Uses json-render flat spec format: `{ root, elements: { id: { type, props, children } } }`.

`CompilePayload` = ChangeUnit | Decision | Validation matrix | Failure set | timeline slice. One payload per surface.

Streaming: full specs for Phase B. Phase C (System-2 text) streams in via `createSpecStreamCompiler` patches into the existing surface.

### 9.2 Catalog definition (json-render)

```ts
const catalog = defineCatalog(schema, {
  components: {
    ChangeOverview:   { props: ChangeOverviewPropsSchema,   description: "One semantic change: title, category, status, scope, confidence, drilldown" },
    BehaviorDelta:    { props: ..., description: "Before/after behavior of a public behavior change" },
    ArchitectureDelta:{ props: ..., description: "Node/edge graph of module/service/flow changes" },
    SchemaDelta:      { props: ..., description: "Table/type/model additions, removals, column/field changes" },
    CodeDiff:         { props: ..., description: "Raw unified diff for one or more files" },
    Decision:         { props: ..., description: "Human decision with options and structured answer actions" },
    TestMatrix:       { props: ..., description: "Validation status rows: tests, typecheck, lint, build" },
    FailureAnalysis:  { props: ..., description: "Failed test/build with linked change units and next actions" },
    ExecutionTimeline:{ props: ..., description: "Meaningful milestones, not every command" },
    Terminal:         { props: ..., description: "PTY output with scrollback" },
    DependencyDelta:  { props: ..., description: "Added/removed packages with reason and usage" },
  },
  actions: {
    answer_decision:     { description: "Submit structured decision answer" },
    delegate_decision:   { description: "Let the agent choose and continue" },
    restore_previous_api_semantics: { description: "Instruct agent to restore previous API behavior" },
    inspect_call_sites:  { description: "Show call sites of a symbol" },
    show_exact_diff:     { description: "Open raw diff for the change" },
    accept_changes:      { description: "Mark semantic review as accepted" },
    request_changes:     { description: "Send structured review feedback to the agent" },
    continue_task:       { description: "Resume the agent" },
    open_terminal:       { description: "Open terminal panel" },
    interrupt_agent:     { description: "Pause the agent" },
    pin_surface:         { description: "Pin surface against auto-replacement" },
    dismiss_surface:     { description: "Dismiss surface and log telemetry" },
  },
});
```

### 9.3 Component prop contracts (high level)

Every component receives only plain serializable data (ids, strings, numbers, arrays). Components render evidence chips (`evidence_count`, `confidence`) linking to `CodeEvidence` drilldown. `Decision` renders options with `tradeoffs` table and actions `answer_decision`/`delegate_decision`. `ArchitectureDelta` renders `nodes`/`edges` (bounded ≤50 nodes) via React Flow. `Terminal` is persistent (mounted once per session, survives surface swaps).

### 9.4 Action allowlist and dispatch

Renderer emits `action:invoke` with zod-validated params and the `sessionId` of the session the window shows; main checks that the session belongs to the open repository and acts on that session, never on one it picks itself (`surface:pin` and `surface:dismiss` carry `sessionId` the same way). Main's `ActionDispatcher` maps action name → handler. The handler performs the side effect (agent instruction, decision answer, terminal open, pin state). Unknown actions and schema-invalid params are rejected and logged. No action string from the model ever reaches an unlisted handler.

### 9.5 Progressive disclosure

Drilldown chain is enforced by compiler output, not by user navigation: `ChangeOverview` → expand → `CodeEvidence` (file/symbol list) → expand → `CodeDiff` → `Terminal` toggle. The raw view is never the default.

### 9.6 SurfaceManager (stability engine)

- Surfaces have ids = `changeunit:<id>` | `decision:<id>` | `validation:<ts>` | `timeline` | `terminal` | `completion` (the completion summary surface emitted when the agent finishes).
- The completion summary shows each test command's last run once, and a failure card for each run that still fails, with that run's own runner, command and exit code. A failure stands until its own command passes (§6.3), and the number of failing tests is the number that run reported, also when it named fewer. When a different test command passed later, the card says so in words. A run that failed without a failing test is counted on its own, and its card says whether it reported any test. An earlier run of the same command is history: it stays in the trace and is not counted. The trace viewer uses the same rule: a run that is still going, was cut off or left no result replaces nothing.
- Accept changes stores a `changes_accepted {changeUnitIds}` telemetry row and nothing else. The summary says how many change units are accepted. One that changes after that is not accepted any more.
- Rules:
  - Minimum lifetime 8s.
  - No replacement while the pointer is inside the workspace or within 2s of the last interaction.
  - Pinned surfaces are exempt from replacement.
  - Low-importance updates apply as patches (spec patch stream), not full swaps.
  - Expansion state and scroll position are keyed by surface id.
  - User-opened raw views are never auto-hidden.
- Replaces PRD §22's ten rules as executable logic with unit tests.

## 10. Agent Adapter (`packages/agent-core`, `packages/agent-codex`)

```ts
interface CodingAgentAdapter {
  readonly id: "codex";
  detect(): Promise<AgentDetection>;                          // binary present, version
  startSession(input: StartSessionInput): Promise<AgentSession>;  // spawn PTY, base commit
  sendInstruction(input: AgentInstruction): Promise<void>;    // stdin turn
  sendDecision(input: StructuredDecision): Promise<void>;     // serialized per §3.1
  interrupt(): Promise<void>;                                 // SIGINT
  resume(): Promise<void>;                                    // continue stdin flow
  stop(): Promise<void>;
  onEvent(handler: (e: NormalizedAgentEvent) => void): Unsubscribe;
  onExit(handler: (code: number) => void): Unsubscribe;
}

interface StartSessionInput {
  repoPath: string; cwd: string; prompt: string;
  model?: string; approvalMode?: "default" | "never" | "on-failure";
  env: Record<string, string>;
}
```

Codex adapter responsibilities: PTY lifecycle, JSONL parse (or transcript normalization fallback), event mapping (spike artifact), approval flow, interrupt/resume, and exit handling. Plus auth error surfacing (missing login → surface actionable FailureAnalysis instead of silent hang).

Each Codex process (`exec` or `exec resume`) is one turn: the adapter mints a `turnId` (`turn_<32 hex>`) and stamps it on every event of that process. Call events carry `callId = ${turnId}:${item.id}`, shared by a call's start and completion, and `reasoning` items map to `agent_reasoning`. Interrupt, steer and stop emit `agent_interrupted` instead of `agent_failed` (§3.1). A missing Codex exit code is stored as `-1` and means unknown. An item with status `failed` sets `commandFailed`, whatever its exit code.

## 11. Storage (`packages/storage`)

SQLite, WAL mode, single file under `~/.jevcode/jevcode.db` (dev: repo-local `./.jevcode/`). better-sqlite3, synchronous for simplicity in main. The worker never writes. The store holds prompts, agent output and diffs, so `openDb` creates `~/.jevcode` with mode 0700 (and tightens an existing one) and `jevcode.db`, `-wal` and `-shm` with mode 0600. A directory chosen through `dbPath` or `JEVCODE_DB` is created 0700 when missing but never chmodded.

Tables: `repositories`, `sessions`, `events` (event store: `id, sessionId, seq, type, payloadJson, ts`). Projections: `agent_events`, `evidence_facts`, `change_units`, `change_unit_files`, `change_unit_symbols`, `decisions`, `decision_options`, `validations`, `failures`, `semantic_events`, `jev_decisions`, `ui_intents`, `ui_snapshots`, `graph_nodes`, `graph_edges`, `commands`, `telemetry_events`, `preferences`, `component_text_cache` (narrator purposes and roles by repo, component and content hash; migration v5), `overview_state` (last snapshot and narrative per repo; migration v5).

Migration v6 adds the `jev_decisions (sessionId, seq)` index that serves the Jev debug panel's latest-decisions query.

`semantic_event` is an event-store type: semantic events are appended to `events` and projected into `semantic_events`, so they survive rebuilds without re-derivation (replayed by `rebuildOnBoot`).

Rebuild-on-boot: projections are derived from `events`. Boot replays incrementally from the last checkpoint seq. Snapshot checkpointing is a stretch. V0 replays full session history (bounded: sessions archive after 30 days or 1M events).

## 12. Security Model (v0 implementation)

1. Renderer sandbox per §3.7. Preload exposes only `window.jevcode` (open repo, session control, action dispatch, terminal I/O, telemetry).
2. All `ipcMain.handle` entries zod-validate payloads and verify `senderFrame` origin.
3. Repo boundary: FileWatcher and GitService accept only paths inside the opened repo. Path-traversal attempts are rejected.
4. Model context redaction: `Redactor` (pattern set: AWS access keys, JWT, private keys, GitHub and Slack tokens, provider API keys (`sk-…`, `sk_live_…`, `AIza…`, `glpat-…`, `npm_…`, `hf_…`, SendGrid), incoming webhook URLs, `Bearer` and `Basic` values, `curl -u`, URL passwords, `aws_secret_access_key`, and the value of any key that ends in a word such as password, secret, token or API key, in YAML, JSON, source code, command lines and `.env` lines, also behind a line number or file name) runs on any repo content and agent transcript before Jev/System-2 calls. Under such a key, a configuration file keeps only an empty value, `true`, `false`, `null` and a reference such as `${NAME}`; any other text also keeps a value that is code from its first character to its last. A value that an earlier rule already replaced is not counted again, so a second pass is a no-op. Redaction events are counted in telemetry.
5. Command logging: every PTY command line stored in `commands` (already a PRD §31 requirement) with `isDestructive` flag.
6. `json-render` specs validated against the catalog zod before render. The catalog is closed (no dynamic component registration from model output).
7. Explainer outbound path: when an Anthropic key is present and the "Explain with a model" setting is on, the app sends repo metadata (component names, paths, import edges, README text and earlier descriptions of components) and session text (the task prompt, step headlines, decision titles, options and answers, and short agent messages) to Anthropic Claude Haiku 4.5. Package descriptions, the README paragraph and session text are sent after secrets are redacted; paths, names, edges and earlier descriptions are sent as they are; file contents are never sent. With no key, or with the setting off, nothing is sent. The key can come from the environment, `.env`, or the Settings page. Details in the console spec §6.2.

## 13. Performance SLOs

| SLO | Target |
|---|---|
| File write → evidence fact persisted | ≤2s p50, ≤5s p95 |
| Fact batch → semantic projection applied | ≤5s |
| Jev Pass A batch (≤8 units) | ≤3s p95 |
| Jev Pass B (single) | ≤2s p95 |
| Phase A skeleton after surface decision | ≤100ms |
| Full surface after Jev result | ≤1s |
| Initial repo index (10k files) | ≤60s background |
| Per-file incremental parse | ≤300ms |
| Renderer main-thread blocked | never (analysis in worker) |
| Event store growth cap | 1M events/session, then archive |
| Trace read: full soak session in main / one `trace:rows` call | ≤1.5s / ≤50ms p95 |
| Trace model: fold of 75k rows / one appended row (benchmark) | ≤500ms / ≤2ms |
| Trace viewer (dev host): soak first paint / full load | ≤300ms / ≤2s |
| Trace viewer: `j` to painted (keydown to next painted frame) | ≤16.7ms p95 |
| Trace viewer: overview layout + paint at Session level | ≤4ms p95, ≤150 overlay nodes |
| Trace viewer: anchor drift on append | ≤1px |
| Trace viewer: canvas layout fresh / sticky (benchmark) | ≤2ms / ≤0.5ms |
| Trace viewer: canvas pinch at Step level (Electron 33) | ≤5% frames dropped |
| Trace viewer: view switch | restored in the toggle's frame |
| Trace viewer: live tick (poll apply + selectors + commit) | ≤16ms p95 (target; soak-scale miss accepted for v1, see docs/perf.md M5) |
| Trace window: soak open, first paint / full load | ≤500ms / ≤3s |

The console and explainer budgets (Console append and scroll, rule-based map, 20k scan, `layoutMap`, Map pan and zoom, snapshot size, narrator first purposes, ingest ratio, model cost) are in `docs/superpowers/specs/2026-10-02-console-and-explainer-design.md` §11.

Measured values and their methods live in `docs/perf.md`.

## 14. Telemetry & Calibration (`packages/telemetry`)

Local-only append table `telemetry_events`: `surface_shown {specHash, confidence, renderMode}`, `view_switched {from,to}`, `evidence_expanded`, `diff_opened`, `terminal_opened`, `decision_answered/overridden/delegated`, `surface_dismissed`, `surface_pinned`, `agent_event_count`, `fact_count`, `changes_accepted {changeUnitIds}`. Exported via debug panel as JSON. Feeds PRD §45/§47 calibration. No network upload in v0.

## 15. Fixtures & Replay (`fixtures/`, `evals/`)

Five scenarios. Each scenario folder contains:
- `events.jsonl` (ordered agent events + evidence facts)
- `expected_units.json` (the ChangeUnits the pipeline should produce)
- `labels/attention.json` and `labels/projection.json` (labeled Pass A/B outputs for evals, keyed by unit slug)
- `golden_specs/*.json` (compiler outputs for snapshot tests)
- `repo/` (minimal seed repository, TypeScript)

1. `oauth` — Google OAuth + identity layer (architecture, schema, decision, one failing test).
2. `rate-limit` — Redis dependency + fail-open decision + validation matrix (the §58 demo).
3. `schema-change` — migration with column add/remove + compatibility note.
4. `api-break` — GET endpoint 404→200+null behavior change.
5. `dep-change` — added + removed packages with lockfile noise (guardrail suppression case).

Replay runner: feeds `events.jsonl` through the real pipeline with Jev in `PlaybackMode` (deterministic stub returning labeled outputs) or `DegradeMode`. Used by M0 UI development, integration tests, and Jev evals.

`replay <fixtureDir> <outDir>` also writes `<outDir>/trace.json` (`TraceBundle`, format `jevcode.trace` v1). `replay export --db <path> --session <id> --out <file>` exports any stored session. Every string in a bundle passes `redactText` and the home directory becomes `~`.

## 16. Testing Strategy

| Level | Scope | Tool |
|---|---|---|
| Contract | zod schemas, guardrails, confidence policy, clustering, compiler pure functions, stability rules | vitest (unit) |
| Property | clustering order-invariance, event idempotency, compiler never emits unknown component/action | fast-check |
| Integration | fixture replay through pipeline (no model), SQLite projection rebuild, IPC round-trips | vitest + electron main harness |
| E2E | scripted demo scenario: open repo → rate-limit task (mocked agent) → decision → answer → completion | Playwright (Electron) |
| Evals | Jev Pass A/B against labeled fixtures. Targets: `should_surface` precision ≥0.9/recall ≥0.85, representation set-accuracy ≥0.75, and score MAE ≤0.15 | evals runner |

No test file is created merely to mirror a source file. Suites follow the packages' existing conventions once established.

## 17. Acceptance Criteria Mapping (PRD §59)

| # | Criterion | Proven by |
|---|---|---|
| 1 | Open local repository | T1 + E2E |
| 2 | Supported agent runs inside Jevcode | T2 + E2E (live or mocked-agent mode) |
| 3 | Structured/normalized agent events | T2 unit tests over recorded JSONL fixtures |
| 4 | Independent observation of repo changes | T3 collectors + fixture replay assertions |
| 5 | Git/file/test evidence stored | storage integration tests |
| 6 | Edits grouped into ChangeUnits | T4 clustering tests on all five fixtures |
| 7 | Jev suppresses obvious low-value events | guardrail + evals (formatting/lockfile cases) |
| 8 | Jev selects among multiple UI representations | projection evals + golden specs |
| 9 | json-render renders constrained surfaces | compiler snapshot tests + renderer smoke |
| 10 | Decision can interrupt agent | T2 interrupt spike + M6 E2E |
| 11 | Developer responds through generated UI | Decision component → `answer_decision` E2E |
| 12 | Structured response resumes agent | T2 resume + M6 E2E |
| 13 | Test failures appear independent of narration | TestCollector fixture with agent claiming success |
| 14 | Completion summary reflects repository evidence | M7 golden completion spec + fixture test |
| 15 | Terminal + raw diff always available | shell chrome + E2E |
| 16 | UI stable during continuous execution | SurfaceManager unit tests + soak (10k events replay) |
| 17 | Jev decisions inspectable in debug mode | debug panel + `jev_decisions` queries |

## 18. Deferred (explicit non-goals, revisited post-MVP)

LSP, call/type graphs, embeddings, coverage/profiling, security scanners, CI/GitHub PR integration, Claude adapter implementation, multi-agent, personalization, policy engine, sandboxing/containers, and semantic Git history productization. Plus team features and Windows/Linux packaging (build config only in v0, target macOS dev first). The read-only trace viewer (`docs/superpowers/specs/2026-09-28-trace-viewer-design.md`) supersedes the deferred replay UI item (plan-owner sign-off under IMPLEMENTATION-PLAN risk R8; design decision D9).

## 19. Build status (stabilization pass, 2026-09-19)

All 17 acceptance criteria evidenced (see `docs/acceptance.md`). Security checklist green
(see `docs/security.md`). Performance vs SLOs recorded in `docs/perf.md`. The demo runbook is in
`docs/demo.md`. Deviations from this document made during stabilization:

- §8.3.2 security guardrail keeps the surface floor but no longer forces the
  `security_change` category for test-only units (a failing test in `tests/auth/…`
  surfaces as `failure`) or for units with an attached decision.
- §8.3.7 failed-unit relevance floor is applied post-model as a floor, not a
  forced value in the pre-clamp.
- §8.3.5 passing-tests suppression additionally requires the unit to have no
  diff line changes at all (`diffStats.added === 0 && diffStats.removed === 0`).
  A unit that both edits code and runs green tests still surfaces.
- Full incremental clustering remains out of scope (§6.1): a rebuild still
  re-clusters the whole session, but rebuilds are debounced to at most one per
  flush burst (25ms trailing idle), and graph-projection fact-ownership /
  import-symbol lookups are Map-indexed (no O(F²)/O(E·F) rescans).
