import { createHash } from "node:crypto";

import type {
  ActionRef,
  ArchitectureEdge,
  ArchitectureNode,
  ChangeUnit,
  Decision,
  DependencyDeltaItem,
  EvidenceFact,
  JsonRenderElement,
  JsonRenderSpec,
  JsonRenderSpecPatch,
  MatrixRow,
  NormalizedAgentEvent,
  SemanticEvent,
  TimelineEvent,
  UIIntent,
} from "@jevcode/contracts";
import { testRunFailed } from "@jevcode/contracts";
import { compileUI } from "@jevcode/ui-compiler";
import type { CompilePayload, FailureData, TimelineData } from "@jevcode/ui-compiler";
import type { GraphEdge, GraphNode } from "@jevcode/semantic-core";

export interface UiStageContext {
  sessionId: string;
  /** In the order they were found. */
  facts: readonly EvidenceFact[];
  decisions: readonly Decision[];
  semanticEvents: readonly SemanticEvent[];
  graphNodes: readonly GraphNode[];
  graphEdges: readonly GraphEdge[];
  agentEvents: readonly NormalizedAgentEvent[];
  units: readonly ChangeUnit[];
}

export function surfaceIdForUnit(unitId: string): string {
  return `changeunit:${unitId}`;
}

export function surfaceIdForDecision(decisionId: string): string {
  return `decision:${decisionId}`;
}

export function surfaceIdForValidation(ts: string): string {
  return `validation:${ts}`;
}

export function surfaceIdForDiff(files: readonly string[]): string {
  // Hash the file list itself: two requests with different files (even of
  // equal length) must produce distinct surface ids.
  const hash = createHash("sha1")
    .update(JSON.stringify(files))
    .digest("hex")
    .slice(0, 16);
  return `diff:${hash}`;
}

export const TERMINAL_SURFACE_ID = "terminal";
export const TIMELINE_SURFACE_ID = "timeline";
export const COMPLETION_SURFACE_ID = "completion";

export function specHash(spec: JsonRenderSpec): string {
  return createHash("sha1").update(JSON.stringify(spec)).digest("hex").slice(0, 16);
}

export function diffSpecs(
  previous: JsonRenderSpec,
  next: JsonRenderSpec,
): { patch: JsonRenderSpecPatch; full: JsonRenderSpec } | null {
  const prevRoot = previous.elements[previous.root];
  const nextRoot = next.elements[next.root];
  if (prevRoot === undefined || nextRoot === undefined) {
    return null;
  }
  if (prevRoot.type !== nextRoot.type || previous.root !== next.root) {
    return null;
  }
  const elements: JsonRenderSpecPatch["elements"] = {};
  for (const [id, element] of Object.entries(next.elements)) {
    const previousElement = previous.elements[id];
    if (
      previousElement === undefined ||
      JSON.stringify(previousElement) !== JSON.stringify(element)
    ) {
      elements[id] = element;
    }
  }
  if (Object.keys(elements).length === 0) {
    return null;
  }
  return {
    patch: { root: next.root, elements },
    full: next,
  };
}

type TestRun = Extract<EvidenceFact, { type: "test_result" }>;

/** The last run of each test command, newest first. It replaces what earlier runs of the command said. */
function lastTestRuns(ctx: UiStageContext): TestRun[] {
  const runs = new Map<string, TestRun>();
  for (const fact of ctx.facts) {
    if (fact.type !== "test_result") continue;
    const command = fact.command.trim();
    runs.delete(command);
    runs.set(command, fact);
  }
  return [...runs.values()].reverse();
}

/**
 * The runs whose failures still stand, newest first. A failure stands until its command passes, or until every change
 * unit with the failing file is validated by a later run, so this never contradicts a unit's own status.
 */
function standingFailures(ctx: UiStageContext): TestRun[] {
  return lastTestRuns(ctx)
    .filter(testRunFailed)
    .flatMap((run) => {
      const failures = run.failures.filter((failure) => {
        // A superseded unit is history: another unit has taken its place.
        const units = ctx.units.filter((unit) => unit.status !== "superseded" && unit.files.includes(failure.file));
        return units.length === 0 || units.some((unit) => unit.status !== "validated");
      });
      const fixed = run.failures.length - failures.length;
      if (fixed > 0 && failures.length === 0) return [];
      return [{ ...run, failures, failed: Math.max(run.failed - fixed, failures.length) }];
    });
}

function failureData(run: TestRun, title: string, ctx: UiStageContext): FailureData {
  return {
    title,
    command: run.command,
    runner: run.runner,
    // -1 means unknown (SPEC §10), as in the agent's own command events.
    exitCode: run.exitCode ?? -1,
    failures: run.failures,
    linkedChangeUnits: ctx.units
      .filter((unit) => run.failures.some((failure) => unit.files.includes(failure.file)))
      .map((unit) => unit.id),
    ...(run.exitCode === undefined ? { note: "The exit code was not reported." } : {}),
  };
}

function matrixRows(ctx: UiStageContext): MatrixRow[] {
  return lastTestRuns(ctx).map((run) => ({
    name: run.command,
    status: testRunFailed(run) ? "failed" : run.passed > 0 ? "passed" : "skipped",
    passed: run.passed,
    failed: run.failed,
    skipped: run.skipped,
  }));
}

export function compileChangeUnitSurface(
  unit: ChangeUnit,
  intent: UIIntent,
  ctx: UiStageContext,
): JsonRenderSpec {
  if (intent.representation === "diff") {
    const summaryIntent: UIIntent = { ...intent, representation: "summary" };
    return compileUI(summaryIntent, buildChangeUnitPayload(unit, summaryIntent, ctx));
  }
  if (intent.representation === "failure") {
    const failure = unitFailure(unit, ctx);
    if (failure === undefined) {
      const summaryIntent: UIIntent = { ...intent, representation: "summary" };
      return compileUI(summaryIntent, buildChangeUnitPayload(unit, summaryIntent, ctx));
    }
    const payload: CompilePayload = {
      kind: "failure",
      failure,
      matrix: { rows: matrixRows(ctx) },
      actions: [
        { action: "show_exact_diff", params: { files: unit.files.slice(0, 3) } },
        { action: "pin_surface", params: { surfaceId: surfaceIdForUnit(unit.id) } },
        { action: "dismiss_surface", params: { surfaceId: surfaceIdForUnit(unit.id) } },
      ],
    };
    return compileUI(intent, payload);
  }
  const payload = buildChangeUnitPayload(unit, intent, ctx);
  return compileUI(intent, payload);
}

export function compileDecisionSurface(
  decision: Decision,
  ctx: UiStageContext,
): JsonRenderSpec {
  const relatedUnitId = decision.affectedChangeUnits[0];
  const relatedUnit = relatedUnitId !== undefined
    ? ctx.units.find((unit) => unit.id === relatedUnitId)
    : undefined;
  const intent: UIIntent = {
    attention: "interrupt",
    subject: "decision",
    representation: "decision",
    density: "normal",
    confidence: 1,
    showEvidence: true,
    showCode: false,
    secondaryViews: relatedUnit !== undefined ? ["ChangeOverview"] : [],
    renderMode: "autonomous",
  };
  const payload: CompilePayload = {
    kind: "decision",
    decision,
    suggestedAnswer: decision.answer !== undefined
      ? { decision: decision.answer.decision, evidence: decision.answer.evidence }
      : undefined,
    relatedUnit: relatedUnit !== undefined
      ? {
          unit: relatedUnit,
          confidence: 1,
          overview: overviewFor(relatedUnit),
        }
      : undefined,
  };
  return compileUI(intent, payload);
}

export function compileTerminalSurface(): JsonRenderSpec {
  return {
    root: "root",
    elements: {
      root: { type: "Terminal", props: { title: "Terminal" } },
    },
  };
}

const COMPLETION_OVERVIEW_LIMIT = 20;
const COMPLETION_CHANGED_FILES_LIMIT = 3;

export function compileCompletionSurface(ctx: UiStageContext): JsonRenderSpec {
  const elements: Record<string, JsonRenderElement> = {};
  const children: string[] = [];

  for (const [index, unit] of ctx.units.entries()) {
    if (index >= COMPLETION_OVERVIEW_LIMIT) break;
    const id = `unit-${index}`;
    elements[id] = {
      type: "ChangeOverview",
      props: {
        title: unit.title,
        category: unit.category,
        status: unit.status,
        evidenceLinks: unit.evidence.slice(0, 10),
      },
      children: [],
    };
    children.push(id);
  }

  const failing = standingFailures(ctx);
  for (const [index, run] of failing.entries()) {
    const id = `failure-${index}`;
    const [firstFailure] = run.failures;
    const title =
      firstFailure === undefined
        ? "Test run failed"
        : run.failures.length === 1
          ? `Failing test: ${firstFailure.testName}`
          : `${run.failures.length} failing tests`;
    elements[id] = { type: "FailureAnalysis", props: { ...failureData(run, title, ctx) }, children: [] };
    children.push(id);
  }

  for (const [index, decision] of ctx.decisions.entries()) {
    if (decision.status !== "open") continue;
    const id = `decision-${index}`;
    elements[id] = {
      type: "Decision",
      props: {
        decisionId: decision.id,
        title: decision.title,
        severity: decision.severity,
        context: decision.context,
        options: decision.options.map((option) => ({
          id: option.id,
          label: option.label,
          description: option.description,
        })),
      },
      children: [],
    };
    children.push(id);
  }

  const changedFiles = [
    ...new Set(ctx.units.flatMap((unit) => unit.files)),
  ].slice(0, COMPLETION_CHANGED_FILES_LIMIT);
  const openDecisions = ctx.decisions.filter(
    (decision) => decision.status === "open",
  ).length;
  const summary =
    `${ctx.units.length} change unit(s), ` +
    `${failing.reduce((total, run) => total + run.failed, 0)} failing test(s), ` +
    `${openDecisions} open decision(s)`;

  const actions: ActionRef[] = [
    {
      action: "accept_changes",
      params: {},
    },
    {
      action: "request_changes",
      params: {},
    },
    ...(changedFiles.length > 0
      ? ([
          {
            action: "show_exact_diff",
            params: { files: changedFiles },
          } as ActionRef,
        ] as ActionRef[])
      : []),
  ];

  elements["root"] = {
    type: "TestMatrix",
    props: {
      title: "Completion summary",
      summary,
      rows: matrixRows(ctx),
      actions,
    },
    children,
  };

  return { root: "root", elements };
}

export function compileCallsiteSurface(
  symbol: string,
  files: readonly string[],
): JsonRenderSpec {
  return {
    root: "root",
    elements: {
      root: {
        type: "ChangeOverview",
        props: {
          title: `Call sites of ${symbol}`,
          category: "api",
          status: "detected",
          confidence: 1,
          scope: "local",
          evidenceLinks: [...files],
        },
      },
    },
  };
}

export function compileDiffSurface(file: string, diff: string): JsonRenderSpec {
  return {
    root: "root",
    elements: {
      root: {
        type: "CodeDiff",
        props: { file, diff },
      },
    },
  };
}

function overviewFor(unit: ChangeUnit): {
  title: string;
  evidenceLinks?: string[];
} {
  return {
    title: unit.title,
    evidenceLinks: unit.evidence.slice(0, 10),
  };
}

function buildChangeUnitPayload(
  unit: ChangeUnit,
  intent: UIIntent,
  ctx: UiStageContext,
): CompilePayload {
  const overview = overviewFor(unit);
  const actions: ActionRef[] = [
    { action: "show_exact_diff", params: { files: unit.files.slice(0, 3) } },
    { action: "pin_surface", params: { surfaceId: surfaceIdForUnit(unit.id) } },
    { action: "dismiss_surface", params: { surfaceId: surfaceIdForUnit(unit.id) } },
    ...(unit.interfacesChanged.length > 0
      ? ([
          {
            action: "restore_previous_api_semantics",
            params: { symbol: unit.symbols[0]?.name ?? unit.title },
          },
        ] as ActionRef[])
      : []),
  ];

  return {
    kind: "changeUnit",
    unit,
    confidence: intent.confidence,
    overview: {
      title: overview.title,
      evidenceLinks: overview.evidenceLinks,
    },
    behavior: {
      subject: unit.title,
      before: unit.behaviorBefore ?? "No recorded prior behavior.",
      after: unit.behaviorAfter ?? unit.title,
    },
    architecture: buildArchitectureData(unit, ctx),
    schema:
      intent.subject === "schema" || unit.schemaChanges.length > 0
        ? {
            title: unit.title,
            migration: unit.schemaChanges[0]?.migration ?? "",
            changes: unit.schemaChanges,
          }
        : undefined,
    dependencies: buildDependencyData(unit),
    matrix: { rows: matrixRows(ctx) },
    failure: unitFailure(unit, ctx),
    timeline: buildTimelineData(ctx),
    actions,
  };
}

/**
 * The semantic graph names nodes by hashed ids (`file_…`, `sym_…`, `dep_…`; semantic-core
 * graph.ts), while this surface names them `file:<path>`, `sym:<symbol id>` and `dep:<name>`.
 * Maps each graph node to the surface node it stands for, so graph edges survive. A symbol
 * name shared by two surface symbols is ambiguous and maps to neither.
 */
function architectureIdsByGraphId(
  graphNodes: readonly GraphNode[],
  nodes: readonly ArchitectureNode[],
): Map<string, string> {
  const surfaceIds = new Set(nodes.map((node) => node.id));
  const symbolIdsByName = new Map<string, string[]>();
  for (const node of nodes) {
    if (!node.id.startsWith("sym:")) continue;
    symbolIdsByName.set(node.label, [...(symbolIdsByName.get(node.label) ?? []), node.id]);
  }
  const byGraphId = new Map<string, string>();
  for (const graphNode of graphNodes) {
    let id: string | undefined;
    if (graphNode.type === "File") {
      const filePath = graphNode.data?.["path"];
      id = `file:${typeof filePath === "string" ? filePath : graphNode.label}`;
    } else if (graphNode.type === "Symbol") {
      const candidates = symbolIdsByName.get(graphNode.label) ?? [];
      id = candidates.length === 1 ? candidates[0] : undefined;
    } else if (graphNode.type === "Dependency") {
      const at = graphNode.label.lastIndexOf("@");
      id = `dep:${at > 0 ? graphNode.label.slice(0, at) : graphNode.label}`;
    }
    if (id !== undefined && surfaceIds.has(id)) byGraphId.set(graphNode.id, id);
  }
  return byGraphId;
}

function buildArchitectureData(
  unit: ChangeUnit,
  ctx: UiStageContext,
): { nodes: ArchitectureNode[]; edges: ArchitectureEdge[]; scope?: "local" | "module" | "subsystem" | "repository"; evidenceCount?: number } | undefined {
  const nodes: ArchitectureNode[] = [];
  const ids = new Set<string>();
  const addNode = (node: ArchitectureNode): void => {
    if (ids.has(node.id) || nodes.length >= 50) return;
    ids.add(node.id);
    nodes.push(node);
  };
  for (const file of unit.files) {
    if (file.includes("test") || file.includes("spec")) continue;
    addNode({ id: `file:${file}`, label: file, kind: "module", path: file });
  }
  for (const symbol of unit.symbols) {
    const kind: ArchitectureNode["kind"] =
      symbol.kind === "class" ? "class"
      : symbol.kind === "function" || symbol.kind === "method" ? "function"
      : symbol.kind === "interface" || symbol.kind === "type" ? "type"
      : "config";
    addNode({
      id: `sym:${symbol.id}`,
      label: symbol.name,
      kind,
      path: symbol.path,
    });
  }
  const dependencyFacts = ctx.facts.filter(
    (fact): fact is Extract<EvidenceFact, { type: "dependency_change" }> =>
      fact.type === "dependency_change",
  );
  for (const fact of dependencyFacts) {
    for (const added of fact.added) {
      addNode({ id: `dep:${added.name}`, label: added.name, kind: "external" });
    }
  }
  const idByGraphId = architectureIdsByGraphId(ctx.graphNodes, nodes);
  const edges: ArchitectureEdge[] = [];
  const seen = new Set<string>();
  for (const edge of ctx.graphEdges) {
    const from = idByGraphId.get(edge.from);
    const to = idByGraphId.get(edge.to);
    if (from === undefined || to === undefined || from === to) continue;
    const key = `${from}\u0000${to}\u0000${edge.type}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (edges.length >= 50) break;
    edges.push({ from, to, label: edge.type });
  }
  return {
    nodes,
    edges,
    scope: unit.blastRadius?.scope,
    evidenceCount: unit.evidence.length,
  };
}

function buildDependencyData(unit: ChangeUnit): {
  title: string;
  added: DependencyDeltaItem[];
  removed: DependencyDeltaItem[];
} {
  const added: DependencyDeltaItem[] = [];
  const removed: DependencyDeltaItem[] = [];
  for (const change of unit.dependencyChanges) {
    const item: DependencyDeltaItem = {
      name: change.name,
      version: change.version ?? change.to,
    };
    if (change.change === "added" || change.change === "upgraded") {
      added.push(item);
    } else {
      removed.push(item);
    }
  }
  return {
    title: added.length > 0 ? (added[0]?.name ?? "dependencies") : "dependencies",
    added,
    removed,
  };
}

/** The unit's failing tests in the last run that still fails in its files. */
function unitFailure(unit: ChangeUnit, ctx: UiStageContext): FailureData | undefined {
  for (const run of standingFailures(ctx)) {
    const failures = run.failures.filter((failure) => unit.files.includes(failure.file));
    if (failures.length > 0) return failureData({ ...run, failures }, unit.title, ctx);
  }
  return undefined;
}

function buildTimelineData(ctx: UiStageContext): TimelineData {
  const events: TimelineEvent[] = [];
  const add = (ts: string, label: string, kind: TimelineEvent["kind"]): void => {
    events.push({
      id: `tl-${events.length}-${ts}`,
      ts,
      label,
      kind,
    });
  };
  for (const event of ctx.agentEvents) {
    switch (event.type) {
      case "command_started":
        add(event.ts, event.command, "command");
        break;
      case "command_completed":
        add(event.ts, `${event.command} (exit ${event.exitCode})`, "command");
        break;
      case "test_completed":
        add(event.ts, `${event.command} (exit ${event.exitCode})`, "validation");
        break;
      case "agent_completed":
        add(event.ts, "agent completed", "agent");
        break;
      case "agent_failed":
        add(event.ts, `agent failed: ${event.error}`, "failure");
        break;
      default:
        break;
    }
  }
  return { title: "Execution timeline", events };
}
