import { execFile } from "node:child_process";
import { chmod, mkdtemp, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { describeStoredBrief, lineChanges, runAuto, type AutoOptions, type AutoOutcome } from "./auto.js";
import { carryForward, generateBrief, unstableSections, type Writer } from "./brief.js";
import { collectRepository } from "./collect.js";
import { AutoConfigSchema } from "./config.js";
import { healthWarning, recordFailure } from "./health.js";
import { hash } from "./io.js";
import { parseHookPayload } from "./hook.js";
import { heuristicGate, jevGate, type GateSignals, type JevQuestion, type JevTransport } from "./jev.js";
import { calibrate, churn, DEFAULT_TUNING, readLedger, readTuning, type LedgerEntry } from "./learning.js";
import { buildPrompt } from "./prompt.js";
import { BriefSchema, renderBrief, validateBrief, type Brief } from "./report.js";
import { acquireLock, withLock } from "./lock.js";
import { checkpointOf, readCheckpoint, saveCheckpoint } from "./state.js";

const exec = promisify(execFile);
const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

async function scratch(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  temporary.push(directory);
  return directory;
}

async function fixture(): Promise<string> {
  const root = await scratch("jevcode-auto-test-");
  for (const dir of ["src/api", "src/auth"]) await mkdir(path.join(root, dir), { recursive: true });
  await writeFile(path.join(root, "src/api/index.ts"), 'import { allowed } from "../auth/policy.js";\nexport const handler = allowed;\n');
  await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => false;\n");
  await writeFile(path.join(root, "README.md"), "# Example\n\nAPI requests go through the authorization policy.\n");
  await exec("git", ["init", "-q", root]);
  await exec("git", ["-C", root, "add", "."]);
  await exec("git", ["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "baseline"]);
  return root;
}

function brief(overrides: Partial<Brief> = {}): Brief {
  return BriefSchema.parse({
    summary: "The API delegates access decisions to a shared policy.",
    architecture: [{ text: "The API imports the authorization policy.", citations: [{ source: "src/api/index.ts", line: 1 }] }],
    review: [{ priority: "high", area: "Authorization", why: "This policy controls API access.", question: "Does the policy deny unauthenticated callers?", citations: [{ source: "src/auth/policy.ts", line: 1 }] }],
    changes: [], checks: [], guidance: [], unknowns: ["Runtime behavior has not been tested."],
    diagrams: [{ title: "Request path", kind: "system", mermaid: "flowchart LR\n  API --> Policy", citations: [{ source: "src/api/index.ts", line: 1 }] }],
    ...overrides,
  });
}

/** Puts another owner's lock file in the place of the one that a run holds. */
async function takeOver(lock: string): Promise<void> {
  await writeFile(`${lock}.new`, JSON.stringify({ pid: process.pid, token: "new owner", expiresAt: Date.now() + 60_000 }));
  await rename(`${lock}.new`, lock);
}

/** A scripted writer that records every prompt it receives. */
function writer(id: string, answers: (Brief | Error | ((prompt: string) => Brief))[]): Writer & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    id, model: `${id}-model`, prompts,
    async run(prompt) {
      prompts.push(prompt);
      const next = answers.length > 1 ? answers.shift() : answers[0];
      if (next instanceof Error) throw next;
      return { value: typeof next === "function" ? next(prompt) : next, usage: { input: 100, output: 20 } };
    },
  };
}

/** Answers gate and claim questions from a table of probabilities; records each request. */
function judge(answers: Record<string, number | string>, fallback = 0.9): JevTransport & { requests: Record<string, JevQuestion>[]; states: unknown[] } {
  const requests: Record<string, JevQuestion>[] = [];
  const states: unknown[] = [];
  return {
    requests, states,
    async systemOne({ state, questions }) {
      requests.push(questions);
      states.push(state);
      return {
        answers: Object.fromEntries(Object.entries(questions).map(([key, question]) => [key, question.type === "choice" ? { choice: answers[key] ?? "update" } : { noul: answers[key] ?? fallback }])),
        usage: { input_tokens: 50, output_tokens: 5 },
      };
    },
  };
}

const signals = (overrides: Partial<GateSignals> = {}): GateSignals => ({
  hasCheckpoint: true, changedSinceBrief: ["src/auth/policy.ts"], removedSinceBrief: [], touchedComponents: [{ path: "src/auth", changed: 1, incoming: 1 }],
  componentCount: 10, newActivityBytes: 0, recentActivity: [], minutesSinceBrief: 30, baseMoved: false, previous: brief(), changes: [], ...overrides,
});

const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString();
const decision = (minute: number, action: "skip" | "run", judge: "jev" | "deterministic" = "jev"): LedgerEntry => ({
  kind: "decision", id: `d${minute}`, at: at(minute), action, reason: "test", judge, worthwhile: 0.4, scope: "update", stale: [],
  signals: { changedFiles: 1, newActivityBytes: 0, minutesSinceBrief: 20 }, jevUsage: null, quickKey: null, session: null,
});
const run = (minute: number, fields: Partial<Extract<LedgerEntry, { kind: "run" }>> = {}): LedgerEntry => ({
  kind: "run", id: `r${minute}`, at: at(minute), trigger: "auto", decision: null, ok: true, error: null, writer: "muse", model: "m", attempts: 1,
  writerUsage: null, jevUsage: null, churn: 0.5, weakClaims: 0, removedClaims: 0, unsupportedAtDefault: 0, removed: [], elapsedMs: 1000, ...fields,
});

describe("outcome-driven tuning", () => {
  it("waits for five weighted samples, then moves one bounded step per evaluation", () => {
    const noisy = [run(1, { churn: 0.05 }), run(2, { churn: 0.05 }), run(3, { churn: 0.1 }), run(4, { churn: 0.05 })];
    expect(calibrate(DEFAULT_TUNING, noisy, new Date(at(10)))).toBe(DEFAULT_TUNING);
    const next = calibrate(DEFAULT_TUNING, [...noisy, run(5, { churn: 0.6 })], new Date(at(10)));
    expect(next).toMatchObject({ gateThreshold: 0.55, debounceMinutes: 15, minFiles: 3, adjustedAt: at(10) });
    expect(next.history.map((entry) => entry.field)).toEqual(["gateThreshold", "debounceMinutes", "minFiles"]);
    // Outcomes already counted do not move it again; new evidence is required.
    expect(calibrate(next, [...noisy, run(5, { churn: 0.6 })], new Date(at(20)))).toBe(next);
    let tuning = DEFAULT_TUNING;
    for (let round = 0; round < 20; round += 1) {
      tuning = calibrate(tuning, Array.from({ length: 5 }, (_, index) => run(100 + round * 10 + index, { churn: 0 })), new Date(at(100 + round * 10 + 9)));
    }
    expect(tuning).toMatchObject({ gateThreshold: 0.85, debounceMinutes: 120, minFiles: 10 });
  });

  it("treats a judged skip followed by a manual request or a large refresh as late", () => {
    const entries = [
      decision(0, "skip"), run(20, { trigger: "manual" }),
      decision(100, "skip"), run(130, { churn: 0.8 }),
      decision(200, "skip"), run(400, { churn: 0.9 }),
      decision(500, "skip", "deterministic"), run(510, { trigger: "manual" }),
    ];
    // Three judged skips (two late) plus two automatic runs with ordinary churn.
    expect(calibrate(DEFAULT_TUNING, entries, new Date(at(600)))).toMatchObject({ gateThreshold: 0.45, debounceMinutes: 6.67, minFiles: 1 });
  });

  it("weights explicit feedback and tightens claim checks after unsupported claims", () => {
    const feedback = (minute: number, verdict: "useful" | "noise" | "late" | "wrong"): LedgerEntry => ({ kind: "feedback", id: `f${minute}`, at: at(minute), verdict, section: null, note: null });
    expect(calibrate(DEFAULT_TUNING, [feedback(1, "late"), feedback(2, "late"), run(3)], new Date(at(5)))).toMatchObject({ gateThreshold: 0.45 });
    expect(calibrate(DEFAULT_TUNING, [feedback(1, "wrong"), run(2, { unsupportedAtDefault: 2 }), run(3), run(4)], new Date(at(5)))).toMatchObject({ verifyThreshold: 0.4, gateThreshold: 0.5 });
    expect(calibrate(DEFAULT_TUNING, [feedback(1, "useful"), feedback(2, "useful"), run(3)], new Date(at(5)))).toMatchObject({ gateThreshold: 0.5, verifyThreshold: 0.35 });
  });

  it("does not blame skips that rightly let small changes accumulate", () => {
    let tuning = DEFAULT_TUNING;
    for (let cycle = 0; cycle < 6; cycle += 1) {
      const base = cycle * 100;
      const skips = [1, 2, 3, 4].map((files, index) => ({ ...decision(base + index * 10, "skip"), id: `s${base + index}`, signals: { changedFiles: files, newActivityBytes: 0, minutesSinceBrief: 20 } }));
      const chosen = { ...decision(base + 45, "run"), id: `d${base}`, signals: { changedFiles: 10, newActivityBytes: 0, minutesSinceBrief: 60 } };
      tuning = calibrate(tuning, [...skips, chosen, run(base + 50, { churn: 0.6, decision: `d${base}` })], new Date(at(base + 60)));
    }
    expect(tuning).toBe(DEFAULT_TUNING);
  });

  it("keeps the claim threshold from ratcheting on its own removals", () => {
    let tuning = DEFAULT_TUNING;
    for (let round = 0; round < 4; round += 1) {
      // One run in five has an unsupported first draft at the default support, whatever the threshold removed.
      const runs = Array.from({ length: 5 }, (_, index) => run(round * 10 + index, { unsupportedAtDefault: index === 0 ? 1 : 0, removedClaims: 3 }));
      tuning = calibrate(tuning, runs, new Date(at(round * 10 + 9)));
    }
    expect(tuning.verifyThreshold).toBe(0.35);
    // A writer whose drafts are often weak moves it one step above the default, no further without a human verdict.
    let weakDrafts = DEFAULT_TUNING;
    for (let round = 0; round < 4; round += 1) {
      weakDrafts = calibrate(weakDrafts, Array.from({ length: 5 }, (_, index) => run(100 + round * 10 + index, { unsupportedAtDefault: index < 2 ? 1 : 0 })), new Date(at(100 + round * 10 + 9)));
    }
    expect(weakDrafts.verifyThreshold).toBe(0.4);
    const verdict: LedgerEntry = { kind: "feedback", id: "fw", at: at(200), verdict: "wrong", section: "review", note: null };
    expect(calibrate(weakDrafts, [verdict, ...Array.from({ length: 5 }, (_, index) => run(201 + index, { unsupportedAtDefault: 1 }))], new Date(at(210))).verifyThreshold).toBe(0.45);
    // A human saying removed entries were correct lowers the threshold directly.
    const harsh: LedgerEntry = { kind: "feedback", id: "fh", at: at(300), verdict: "harsh", section: "architecture", note: null };
    expect(calibrate(weakDrafts, [harsh], new Date(at(301))).verifyThreshold).toBe(0.35);
    const strict = { ...DEFAULT_TUNING, verifyThreshold: 0.5 };
    const clean = Array.from({ length: 10 }, (_, index) => run(index));
    expect(calibrate(strict, clean, new Date(at(20))).verifyThreshold).toBe(0.45);
  });

  it("reports added and removed lines as multisets, ignoring blank lines and moves", () => {
    expect(lineChanges("a\nb\n\nc\n", "b\na\nc\n// note\n")).toEqual({ added: ["// note"], removed: [] });
    expect(lineChanges("x = 1\nx = 1\n", "x = 1\n")).toEqual({ added: [], removed: ["x = 1"] });
  });

  it("measures churn by section wording, not by regenerated summaries", () => {
    const base = brief();
    expect(churn(null, base)).toBe(1);
    expect(churn(base, { ...base, summary: "Completely different words here." })).toBe(0);
    const revised = { ...base, changes: [{ text: "Authorization now accepts named users.", citations: [{ source: "src/auth/policy.ts", line: 1 }] }] };
    expect(churn(base, revised)).toBeCloseTo(1 / 7);
    // An incremental run that revised exactly what it was asked to is not noise.
    expect(churn(base, revised, ["changes"])).toBe(1);
    expect(churn(base, base, ["changes", "review"])).toBe(0);
  });
});

describe("refresh gate", () => {
  it("asks Jev once for worth, scope and per-section staleness", async () => {
    const transport = judge({ worthwhile: 0.8, scope: "update", stale_changes: 0.9, stale_review: 0.7, stale_architecture: 0.2 }, 0.1);
    const judgment = await jevGate(transport, signals());
    expect(transport.requests).toHaveLength(1);
    expect(Object.keys(transport.requests[0]!)).toEqual(expect.arrayContaining(["worthwhile", "scope", "stale_diagrams", "stale_unknowns"]));
    expect(judgment).toMatchObject({ worthwhile: 0.8, scope: "update", stale: ["review", "changes"], judge: "jev", usage: { input: 50, output: 5 } });
    expect((await jevGate(judge({ scope: "full" }, 0.1), signals())).stale).toHaveLength(7);
    await expect(jevGate({ systemOne: async () => ({ answers: { worthwhile: { noul: 0.9 } } }) }, signals())).rejects.toThrow("scope");
  });

  it("falls back to an interpretable heuristic that scales with change size and shape", () => {
    expect(heuristicGate(signals({ hasCheckpoint: false, previous: null }), 2)).toMatchObject({ scope: "full", worthwhile: 1 });
    const small = heuristicGate(signals(), 2);
    const large = heuristicGate(signals({ changedSinceBrief: ["a", "b", "c", "d"], touchedComponents: [{ path: "src/auth", changed: 4, incoming: 5 }] }), 2);
    expect(small.worthwhile).toBeLessThan(0.5);
    expect(large.worthwhile).toBeGreaterThan(0.5);
    expect(small.stale).not.toContain("architecture");
    expect(large.stale).toEqual(expect.arrayContaining(["architecture", "diagrams", "guidance"]));
  });
});

describe("brief generation pipeline", () => {
  it("carries forward unchanged sections and drops carried entries whose citations moved", async () => {
    const root = await fixture();
    const context = await collectRepository({ repo: root });
    const previous = brief({ guidance: [{ text: "Keep policy decisions in one module.", basis: "proposed", citations: [{ source: "src/auth/policy.ts", line: 40 }] }] });
    const fresh = brief({ summary: "New summary.", architecture: [], changes: [{ text: "The policy changed.", citations: [{ source: "src/auth/policy.ts", line: 1 }] }] });
    const merged = carryForward(fresh, { previous, stale: ["changes"] }, context);
    expect(merged.summary).toBe("New summary.");
    expect(merged.architecture).toEqual(previous.architecture);
    expect(merged.changes).toEqual(fresh.changes);
    expect(merged.guidance).toEqual([]);
  });

  it("revises sections whose carried citations name previous-run excerpts or changed files", async () => {
    const root = await fixture();
    const context = await collectRepository({ repo: root });
    const hashes = Object.fromEntries(Object.entries(context.files).map(([file, info]) => [file, info.hash]));
    expect(unstableSections(brief(), hashes, context)).toEqual([]);
    expect(unstableSections(brief({ changes: [{ text: "A change.", citations: [{ source: "patch:1", line: 2 }] }] }), hashes, context)).toEqual(["changes"]);
    expect(unstableSections(brief(), { ...hashes, "src/api/index.ts": "older" }, context)).toEqual(["architecture", "diagrams"]);
  });

  it("falls back to the next writer after a provider failure or an unrepairable answer", async () => {
    const root = await fixture();
    const context = await collectRepository({ repo: root });
    const options = { context, prompt: "assignment", deadline: Date.now() + 60_000, signal: new AbortController().signal, judge: null, verifyThreshold: 0.35, log: () => {} };
    const failing = writer("muse", [new Error("OpenCode exited with code 1")]);
    const backup = writer("deepseek", [brief()]);
    expect(await generateBrief({ ...options, writers: [failing, backup] })).toMatchObject({ writer: "deepseek", attempts: 2, writerUsage: { input: 100, output: 20 } });
    const invalid = brief({ architecture: [{ text: "Invented.", citations: [{ source: "src/missing.ts", line: 1 }] }] });
    const wrong = writer("muse", [invalid, invalid]);
    const result = await generateBrief({ ...options, writers: [wrong, writer("deepseek", [brief()])] });
    // Two rejected answers from the first writer were paid for as well.
    expect(result).toMatchObject({ writer: "deepseek", attempts: 3, writerUsage: { input: 300, output: 60 }, writerUsageComplete: false });
    expect(wrong.prompts[1]).toContain("failed validation: Brief cites unavailable source");
    expect(context.limitations.join(" ")).toContain("no Jev (TypeSafe) key");
    await expect(generateBrief({ ...options, writers: [writer("muse", [new Error("Source changed during review.")]), backup] })).rejects.toThrow("changed during");
    // An unparseable answer gets one format repair from the same writer; schema repairs name the fields.
    const garbled = Object.assign(new Error("The writer did not return a complete structured brief."), { name: "WriterFormatError", answer: "{\"summary\": " });
    const flaky = writer("muse", [garbled, { ...brief(), summary: "x".repeat(700) }, brief()]);
    expect(await generateBrief({ ...options, writers: [flaky] })).toMatchObject({ writer: "muse", attempts: 3 });
    expect(flaky.prompts[1]).toContain("not one parseable JSON object");
    expect(flaky.prompts[2]).toContain("summary: String must contain at most 600 character(s)");
  });

  it("repairs weakly supported claims once and removes the ones Jev still rejects", async () => {
    const root = await fixture();
    const context = await collectRepository({ repo: root });
    const first = brief({ changes: [{ text: "The API now caches responses.", citations: [{ source: "src/api/index.ts", line: 2 }] }] });
    const repaired = brief({ changes: [{ text: "The API still caches responses.", citations: [{ source: "src/api/index.ts", line: 2 }] }] });
    const author = writer("muse", [first, repaired]);
    // c0 architecture, c1 review, c2 changes, c3 diagram: the change claim stays unsupported.
    const transport = judge({ c2: 0.1 });
    const result = await generateBrief({ context, prompt: "assignment", writers: [author], deadline: Date.now() + 120_000, signal: new AbortController().signal, judge: transport, verifyThreshold: 0.35, log: () => {} });
    expect(author.prompts).toHaveLength(2);
    expect(author.prompts[1]).toContain("evidence check found entries");
    expect(author.prompts[1]).toContain("caches responses");
    expect(transport.requests).toHaveLength(2);
    expect(result).toMatchObject({ weakClaims: 1, removedClaims: 1, jevUsage: { input: 100, output: 10 }, removed: [{ section: "changes", support: 0.1, text: "The API still caches responses." }] });
    expect(result.brief.changes).toEqual([]);
    expect(result.brief.unknowns.at(-1)).toContain("removed from changes");
    expect(result.brief.architecture).toHaveLength(1);
  });

  it("removes weak carried entries in place instead of rewriting a carried section", async () => {
    const root = await fixture();
    const context = await collectRepository({ repo: root });
    const reviewEntry = (area: string) => ({ priority: "medium" as const, area, why: "It controls access.", question: "Is this tested?", citations: [{ source: "src/auth/policy.ts", line: 1 }] });
    const previous = brief({ review: [reviewEntry("Policy default"), reviewEntry("Unrelated claim")], unknowns: ["Old question.", "2 generated entries were removed from changes because the cited evidence did not support them."] });
    const fresh = brief({ summary: "Updated.", architecture: [], review: [], diagrams: [], unknowns: ["New question."], changes: [{ text: "The policy changed.", citations: [{ source: "src/auth/policy.ts", line: 1 }] }] });
    const author = writer("muse", [fresh]);
    // Claims in order: architecture c0, review c1 and c2 (carried), changes c3, diagram c4. Only carried c2 is weak.
    const result = await generateBrief({ context, prompt: "assignment", writers: [author], deadline: Date.now() + 120_000, signal: new AbortController().signal, judge: judge({ c2: 0.1 }), verifyThreshold: 0.35, carry: { previous, stale: ["changes"] }, log: () => {} });
    expect(author.prompts).toHaveLength(1);
    expect(result.brief.review.map((entry) => entry.area)).toEqual(["Policy default"]);
    expect(result).toMatchObject({ removedClaims: 1, unsupportedAtDefault: 1 });
    expect(result.brief.unknowns).toEqual(["Old question.", "New question.", "1 generated entry was removed from review because the cited evidence did not support it."]);
  });

  it("hands previous entries to an update without run-specific citation ids", async () => {
    const root = await fixture();
    const context = await collectRepository({ repo: root });
    const previous = brief({ changes: [{ text: "The handler changed.", citations: [{ source: "patch:2", line: 6 }, { source: "src/api/index.ts", line: 1 }] }] });
    const prompt = buildPrompt(context, undefined, null, { previous, stale: ["changes"], changedSinceBrief: [], baseMoved: false, evidence: [{ source: "patch:2", line: 6, path: "src/api/index.ts", text: "+export const handler = allowed;" }] });
    const section = prompt.slice(prompt.indexOf("Previous content of the stale sections"), prompt.indexOf("Final report JSON schema"));
    expect(section).toContain("+export const handler = allowed;");
    expect(section).toContain('"source":"src/api/index.ts"');
    expect(section).not.toContain("patch:2");
  });

  it("renders safe Mermaid diagrams and drops unsafe ones without failing the brief", async () => {
    const root = await fixture();
    const context = await collectRepository({ repo: root });
    expect(renderBrief(await validateBrief(brief(), context), context)).toContain("```mermaid\nflowchart LR\n  API --> Policy\n```");
    // Node names that resemble directives are ordinary diagrams.
    for (const mermaid of ["flowchart LR\n  Link --> Store", "flowchart LR\n  Class --> Registry", "sequenceDiagram\n  Link->>Client: target", "flowchart LR\n  Style --> Theme"]) {
      expect((await validateBrief({ ...brief(), diagrams: [{ title: "Names", kind: "system", mermaid, citations: [{ source: "src/api/index.ts", line: 1 }] }] }, context)).diagrams).toHaveLength(1);
    }
    for (const mermaid of [
      "flowchart LR\n  A --> B\n  click A \"https://example.invalid\"", "flowchart LR\n  A[<img src=x>] --> B", "%%{init: {}}%%\nflowchart LR\n  A --> B", "pie title X\n  \"a\": 1",
      "sequenceDiagram\n  A->>B: hi\n  link A: Docs @ example", "flowchart LR\n  A@{ img: \"x.png\" } --> B",
      "flowchart LR\n  A --> B\n  style A fill:#f00", "flowchart LR\n  A --> B\n  classDef red fill:#f00", "flowchart LR\n  A --> B\n  class A red", "flowchart LR\n  A --> B\n  linkStyle 0 stroke:#f00",
    ]) {
      const checked = await collectRepository({ repo: root });
      const result = await validateBrief({ ...brief(), diagrams: [{ title: "Unsafe", kind: "system", mermaid, citations: [{ source: "src/api/index.ts", line: 1 }] }] }, checked);
      expect([mermaid, result.diagrams.length]).toEqual([mermaid, 0]);
      expect(checked.limitations.join(" ")).toContain("Dropped 1 generated diagram");
    }
  });
});

describe("automatic refresh", () => {
  const config = AutoConfigSchema.parse({ base: "head" });
  // Checkpoints carry the real collection time, so the injected clock moves forward from now.
  const start = Date.now();
  const later = (minutes: number) => () => new Date(start + minutes * 60_000);
  async function auto(root: string, state: string, overrides: Partial<AutoOptions>) {
    return runAuto({ repo: root, logs: [], session: null, trigger: "hook", dryRun: false, stateDir: state, config, judge: null, writers: [writer("muse", [brief()])], log: () => {}, ...overrides });
  }

  const described = async (state: string, root: string, now?: Date) => describeStoredBrief(state, (await readCheckpoint(state, root))!, now);

  it("skips cheaply when nothing changed, debounces, and runs an incremental update when Jev says so", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    expect(await auto(root, state, {})).toMatchObject({ action: "skip", reason: "no changes or agent activity to brief yet" });

    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = (user: string) => user !== \"\";\n");
    const first = writer("muse", [brief()]);
    const created = await auto(root, state, { writers: [first], now: later(0) });
    expect(created).toMatchObject({ action: "run", reason: "full brief written by muse" });
    expect(await readFile(created.briefPath!, "utf8")).toContain("```mermaid");
    expect((await readCheckpoint(state, root))?.brief.diagrams).toHaveLength(1);

    expect(await auto(root, state, { now: later(1) })).toMatchObject({ action: "skip", reason: "no source or activity change since the last check" });
    await writeFile(path.join(root, "src/api/index.ts"), 'import { allowed } from "../auth/policy.js";\nexport const handler = (user: string) => allowed(user);\n');
    expect(await auto(root, state, { now: later(2) })).toMatchObject({ action: "skip", reason: "last brief is under 10 minutes old" });

    const transport = judge({ worthwhile: 0.9, scope: "update", stale_architecture: 0.1, stale_review: 0.1, stale_checks: 0.1, stale_guidance: 0.1, stale_unknowns: 0.1, stale_diagrams: 0.1 });
    const updater = writer("muse", [(prompt) => {
      expect(prompt).toContain("UPDATE MODE");
      // Jev marked only changes stale; architecture and diagrams cite the edited handler, so they are revised too.
      expect(prompt).toContain("Revise only these stale sections: architecture, changes, diagrams");
      return brief({
        summary: "The handler now passes the user to the policy.", review: [], unknowns: [],
        architecture: [{ text: "The handler passes each user to the authorization policy.", citations: [{ source: "src/api/index.ts", line: 2 }] }],
        changes: [{ text: "The handler forwards the user to the policy.", citations: [{ source: "src/api/index.ts", line: 2 }] }],
        diagrams: [{ title: "Request path", kind: "system", mermaid: "flowchart LR\n  Handler -->|user| Policy", citations: [{ source: "src/api/index.ts", line: 2 }] }],
      });
    }]);
    const updated = await auto(root, state, { judge: transport, writers: [updater], now: later(30) });
    expect(updated).toMatchObject({ action: "run", reason: "update brief written by muse" });
    const saved = (await readCheckpoint(state, root))!.brief;
    expect(saved.changes[0]?.text).toContain("forwards the user");
    expect(saved.architecture[0]?.text).toContain("passes each user");
    // The review cites the unchanged policy file, so it is carried forward verbatim.
    expect(saved.review).toEqual(brief().review);
    expect(saved.unknowns).toEqual(brief().unknowns);
    // One gate request, then one claim check over the merged brief.
    expect(transport.requests.map((questions) => Object.keys(questions).length)).toEqual([9, 4]);
    // The gate saw what changed in the handler since the brief, not just its path.
    expect(transport.states[0]).toMatchObject({ changes: [{ path: "src/api/index.ts", added: 1, removed: 1, lines: ["+ export const handler = (user: string) => allowed(user);", "- export const handler = allowed;"] }] });

    const ledger = await readLedger(state, root);
    expect(ledger.map((entry) => entry.kind === "decision" ? `${entry.action}:${entry.judge}` : entry.kind)).toEqual([
      "skip:deterministic", "run:heuristic", "run", "skip:deterministic", "skip:deterministic", "run:jev", "run",
    ]);
    expect(ledger.at(-1)).toMatchObject({ kind: "run", ok: true, writer: "muse", writerUsage: { input: 100, output: 20 } });
    expect(await readTuning(state, root)).toMatchObject({ gateThreshold: 0.5 });
  });

  it("records a judged skip, backs off after a failure, and never nests or overlaps", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    await auto(root, state, { now: later(0) });
    await writeFile(path.join(root, "README.md"), "# Example\n\nTypo fixed.\n");
    expect(await auto(root, state, { judge: judge({ worthwhile: 0.2, scope: "skip" }), now: later(30) })).toMatchObject({ action: "skip", reason: expect.stringContaining("jev judged a refresh not worthwhile") });

    await writeFile(path.join(root, "README.md"), "# Example\n\nA larger rewrite.\n");
    const invalid = brief({ architecture: [{ text: "Invented.", citations: [{ source: "src/missing.ts", line: 1 }] }] });
    expect(await auto(root, state, { writers: [writer("muse", [invalid]), writer("deepseek", [invalid])], judge: judge({ worthwhile: 0.9 }), now: later(60) })).toMatchObject({ action: "failed" });
    expect((await readLedger(state, root)).at(-1)).toMatchObject({ kind: "run", ok: false, writer: "deepseek", attempts: 4, writerUsage: { input: 400, output: 80 } });
    expect(await auto(root, state, { now: later(61) })).toMatchObject({ action: "skip", reason: expect.stringContaining("previous automatic brief failed") });

    process.env.JEVCODE_BRIEFING = "1";
    try { expect(await auto(root, state, {})).toMatchObject({ action: "skip", reason: "inside a briefing run" }); }
    finally { delete process.env.JEVCODE_BRIEFING; }

    const running = (await acquireLock(path.join(state, hash(root) + ".auto.lock"), 60_000))!;
    expect(await auto(root, state, {})).toMatchObject({ action: "coalesced" });
    await running.release();
    expect(await auto(root, state, { config: { ...config, enabled: false } })).toMatchObject({ action: "disabled", reason: "automatic briefs are disabled globally" });
  });

  it("accumulates agent activity since the last brief across judged skips", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    const transcript = path.join(state, "session.jsonl");
    const turn = (text: string) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";
    await writeFile(transcript, turn("Started reviewing the policy.").repeat(40));
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    await auto(root, state, { logs: [transcript], now: later(0) });
    const quiet = judge({ worthwhile: 0.1, scope: "skip" });
    for (const [minute, size] of [[20, 3000], [40, 5000]] as const) {
      await writeFile(transcript, turn("x".repeat(size)), { flag: "a" });
      expect(await auto(root, state, { logs: [transcript], judge: quiet, now: later(minute) })).toMatchObject({ action: "skip" });
    }
    const skips = (await readLedger(state, root)).filter((entry): entry is Extract<LedgerEntry, { kind: "decision" }> => entry.kind === "decision" && entry.judge === "jev");
    expect(skips[1]!.signals.newActivityBytes).toBeGreaterThan(skips[0]!.signals.newActivityBytes + 4000);
  });

  it("launches a detached run from a hook payload that uses the caller's state directory", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-hook-state-");
    const cli = new URL("../dist/cli.js", import.meta.url).pathname;
    const started = Date.now();
    // A private config home: the child must not depend on this machine's automatic-brief settings.
    const env = { ...process.env, JEVCODE_BRIEFING: "", XDG_CONFIG_HOME: await scratch("jevcode-config-") };
    const hook = exec(process.execPath, [cli, "auto", "--hook", "claude", "--state-dir", state], { env });
    hook.child.stdin!.end(JSON.stringify({ hook_event_name: "Stop", session_id: "s1", cwd: root, transcript_path: null }));
    expect(await hook).toMatchObject({ stdout: "" });
    expect(Date.now() - started).toBeLessThan(5000);
    let ledger: LedgerEntry[] = [];
    for (let attempt = 0; attempt < 100 && ledger.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      ledger = await readLedger(state, root);
    }
    expect(ledger).toMatchObject([{ kind: "decision", action: "skip", reason: "no changes or agent activity to brief yet", session: "s1" }]);
    // The child appends its outcome line after recording the decision.
    let log = "";
    for (let attempt = 0; attempt < 50 && !log.includes("skip:"); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      log = await readFile(path.join(state, "auto.log"), "utf8").catch(() => "");
    }
    expect(log).toContain("skip: no changes or agent activity to brief yet");
  }, 15000);

  it("lets small conversation turns add up past the cheap skip", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    const transcript = path.join(state, "session.jsonl");
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    await auto(root, state, { logs: [transcript], now: later(0) });
    const reasons: string[] = [];
    for (let turn = 1; turn <= 3; turn += 1) {
      await writeFile(transcript, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "y".repeat(1200) }] } }) + "\n", { flag: "a" });
      reasons.push((await auto(root, state, { logs: [transcript], judge: judge({ worthwhile: 0.1, scope: "skip" }), now: later(30 + turn) })).reason);
    }
    expect(reasons[0]).toBe("no source or activity change since the last check");
    expect(reasons[1]).toContain("jev judged a refresh not worthwhile");
  });

  it("re-checks once without back-off when the checkout moved during the run", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    const pending = path.join(state, hash(root) + ".pending");
    let call = 0;
    const moving: Writer = {
      id: "muse", model: "m",
      async run() {
        call += 1;
        // A trigger during the last pass leaves its marker for the next run instead of being dropped.
        if (call === 2) await writeFile(pending, "");
        if (call === 1) {
          // The agent keeps editing and stops again while the first brief is being written.
          await writeFile(path.join(root, "src/api/index.ts"), 'import { allowed } from "../auth/policy.js";\nexport const handler = () => allowed();\n');
          await writeFile(pending, "");
        }
        return { value: brief(), usage: null };
      },
    };
    const outcome = await auto(root, state, { writers: [moving], now: later(0) });
    expect(outcome).toMatchObject({ action: "run" });
    expect(call).toBe(2);
    expect(await readFile(pending, "utf8")).toBe("");
    const runs = (await readLedger(state, root)).filter((entry) => entry.kind === "run");
    expect(runs).toMatchObject([{ ok: false, error: expect.stringContaining("changed during") }, { ok: true }]);
  });

  it("stops the writer early when the checkout moves, and backs off after two such runs", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    await auto(root, state, { now: later(0) });
    let edits = 0;
    const editing: Writer = {
      id: "muse", model: "m",
      async run(_prompt, options) {
        edits += 1;
        await writeFile(path.join(root, "src/api/index.ts"), `export const handler = () => ${edits};\n`);
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 5000);
          options.signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("Briefing cancelled; no successful checkpoint was saved.")); }, { once: true });
        });
        return { value: brief(), usage: null };
      },
    };
    const busy = { writers: [editing], judge: judge({ worthwhile: 0.9, scope: "full" }), watchMs: 50 };
    await writeFile(path.join(root, "README.md"), "# Example\n\nThe agent is still working.\n");
    const started = Date.now();
    expect(await auto(root, state, { ...busy, now: later(30) })).toMatchObject({ action: "failed", reason: expect.stringContaining("stopped early") });
    expect(Date.now() - started).toBeLessThan(4000);
    expect(await auto(root, state, { ...busy, now: later(32) })).toMatchObject({ action: "failed" });
    expect(await auto(root, state, { ...busy, now: later(34) })).toMatchObject({ action: "skip", reason: expect.stringContaining("previous automatic brief failed") });
    expect(edits).toBe(2);
  });

  it("keeps the writer running when staging, a database or a lockfile moves but the source does not", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    await writeFile(path.join(root, "dev.sqlite3"), "a");
    await writeFile(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const steady: Writer = {
      id: "muse", model: "m",
      async run(_prompt, options) {
        const wait = () => new Promise((resolve, reject) => { setTimeout(resolve, 1_500); options.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }); });
        await writeFile(path.join(root, "dev.sqlite3"), "ab");
        await writeFile(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.1'\n");
        await wait();
        await exec("git", ["-C", root, "add", "-A"]);
        await wait();
        return { value: brief(), usage: null };
      },
    };
    expect(await auto(root, state, { writers: [steady], watchMs: 50, now: later(0) })).toMatchObject({ action: "run" });
  }, 30_000);

  it("stops the writer when the command is cancelled, frees the lock, and does not back off", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    const stop = new AbortController();
    const waiting: Writer = {
      id: "muse", model: "m",
      run: (_prompt, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
        stop.abort();
      }),
    };
    expect(await auto(root, state, { writers: [waiting], signal: stop.signal, now: later(0) })).toMatchObject({ action: "failed", reason: expect.stringContaining("cancelled") });
    expect((await readLedger(state, root)).at(-1)).toMatchObject({ kind: "run", ok: false, error: expect.stringContaining("cancelled") });
    expect(await auto(root, state, { now: later(1) })).toMatchObject({ action: "run" });
  }, 30_000);

  it("does not count a change as judged when the run is cancelled during the gate", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    await auto(root, state, { now: later(0) });
    await writeFile(path.join(root, "README.md"), "# Example\n\nRewritten.\n");
    const stop = new AbortController();
    const gate: JevTransport = { systemOne: async () => { stop.abort(); throw new Error("aborted"); } };
    expect(await auto(root, state, { judge: gate, signal: stop.signal, now: later(30) })).toMatchObject({ action: "failed", reason: expect.stringContaining("cancelled") });
    expect(await auto(root, state, { judge: judge({ worthwhile: 0.9 }), now: later(31) })).toMatchObject({ action: "run" });
  });

  it("publishes nothing when the run is cancelled, its source changes or its lock is taken over during the claim check", async () => {
    const events: [string, (at: { root: string; lock: string; stop: AbortController }) => unknown][] = [
      ["cancelled", ({ stop }) => stop.abort()],
      ["Source changed during review", ({ root }) => writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => null;\n")],
      ["another run took over", ({ lock }) => takeOver(lock)],
    ];
    for (const [reason, happen] of events) {
      const root = await fixture();
      const state = await scratch("jevcode-auto-state-");
      await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
      for (let failure = 0; failure < 3; failure += 1) await recordFailure(state, "OpenCode exited with code 1", new Date(start));
      const lock = path.join(state, hash(root) + ".auto.lock");
      const stop = new AbortController();
      const supported = judge({ worthwhile: 0.9 });
      let claimSignal: AbortSignal | undefined;
      const transport: JevTransport = {
        async systemOne(request, options) {
          if (!("worthwhile" in request.questions)) { claimSignal = options?.signal; await happen({ root, lock, stop }); }
          return supported.systemOne(request);
        },
      };
      expect(await auto(root, state, { judge: transport, signal: stop.signal, now: later(0) })).toMatchObject({ action: "failed", reason: expect.stringContaining(reason) });
      expect(claimSignal?.aborted).toBe(reason === "cancelled");
      expect(await readCheckpoint(state, root)).toBeNull();
      expect((await readdir(state)).filter((file) => /snapshot|\.md$/.test(file))).toEqual([]);
      expect((await readLedger(state, root)).at(-1)).toMatchObject({ kind: "run", ok: false, error: expect.stringContaining(reason) });
      expect(await healthWarning(state)).toContain("3 runs in a row");
    }
  }, 30_000);

  it("ignores the lock files of an older version and serializes concurrent triggers", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    const lock = path.join(state, hash(root) + ".auto.lock");
    // A live PID (reused after a crash) whose owner's own expiry has passed.
    await writeFile(lock, JSON.stringify({ pid: process.pid, token: "old", expiresAt: Date.now() - 1 }));
    expect(await auto(root, state, { now: later(0) })).toMatchObject({ action: "run" });
    await writeFile(lock, "12345");
    expect(await auto(root, state, { now: later(1) })).toMatchObject({ action: "skip" });

    await writeFile(path.join(root, "README.md"), "# Example\n\nRewritten.\n");
    const slow: Writer = { id: "muse", model: "m", run: async () => { await new Promise((resolve) => setTimeout(resolve, 300)); return { value: brief(), usage: null }; } };
    const [first, second] = await Promise.all([
      auto(root, state, { writers: [slow], judge: judge({ worthwhile: 0.9, scope: "full" }), now: later(30) }),
      new Promise((resolve) => setTimeout(resolve, 100)).then(() => auto(root, state, { writers: [slow], now: later(30) })),
    ]);
    expect(second).toMatchObject({ action: "coalesced" });
    expect([first.action, first.reason]).toEqual(["run", "full brief written by muse"]);
    const tail = (await readLedger(state, root)).slice(-4).map((entry) => entry.kind === "decision" ? entry.action : entry.kind);
    // The coalesced trigger may land before or after the run decision; the run then re-checks and finds nothing new.
    expect(tail.slice(0, 2).sort()).toEqual(["coalesced", "run"]);
    expect(tail.slice(2)).toEqual(["run", "skip"]);
  });

  it("weighs the activity of each session that stopped while another one's brief was written", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    const turn = (text: string) => JSON.stringify({ role: "assistant", text }) + "\n";
    const transcript = async (session: string, text: string) => {
      const file = path.join(state, `${session}.jsonl`);
      await writeFile(file, turn(text));
      return file;
    };
    const secret = "Zx9mQ7planted";
    const piped = turn(`Session B logged in with db_password: ${secret} and wrote ${"b".repeat(3000)}`) + turn("Session B decided to keep the retry limit.");
    const waits = async () => {
      const files = (await readdir(state)).filter((file) => file.includes(".pending"));
      return Promise.all(files.map(async (file) => ({ mode: (await stat(path.join(state, file))).mode & 0o777, text: await readFile(path.join(state, file), "utf8") })));
    };
    const others: AutoOutcome[] = [];
    let markers: Awaited<ReturnType<typeof waits>> = [];
    const author = writer("muse", [brief()]);
    const busy: Writer = { ...author, async run(...request) {
      if (author.prompts.length === 0) {
        others.push(await auto(root, state, { session: "b", trigger: "host", activityText: piped, now: later(0) }));
        others.push(await auto(root, state, { session: "c", logs: [await transcript("c", `Session C moved the parser. ${"c".repeat(3000)}`)], now: later(0) }));
        markers = await waits();
      }
      return author.run(...request);
    } };
    const gate = judge({ worthwhile: 0.9, scope: "full" });
    const mine = { session: "a", logs: [await transcript("a", "Session A opened the policy.")], judge: gate };
    expect(await auto(root, state, { ...mine, writers: [busy], now: later(0) })).toMatchObject({ action: "run" });
    expect(others).toMatchObject([{ action: "coalesced" }, { action: "coalesced" }]);
    expect(markers.map((marker) => marker.mode)).toEqual([0o600, 0o600]);
    expect(markers.map((marker) => marker.text).join()).toContain("Session B decided to keep the retry limit.");
    expect(markers.map((marker) => marker.text).join()).not.toContain(secret);

    expect(author.prompts).toHaveLength(2);
    for (const said of ["Session A opened", "Session B decided", "Session C moved"]) expect(author.prompts[1]).toContain(said);
    expect(author.prompts[1]).not.toContain(secret);
    const decisions = (await readLedger(state, root)).filter((entry): entry is Extract<LedgerEntry, { kind: "decision" }> => entry.kind === "decision" && entry.action === "run");
    expect(["b", "c"]).toContain(decisions[1]?.session);
    expect(decisions[1]?.signals.newActivityBytes).toBeGreaterThan(6000);
    expect(await waits()).toEqual([]);
    // It has been seen, so the same activity asks for nothing at the next stop.
    expect(await auto(root, state, { session: "b", activityText: piped, now: later(30) })).toMatchObject({ reason: "no source or activity change since the last check" });

    // A marker that no run was left to use waits for the next one, also when that one is for another session.
    const running = (await acquireLock(path.join(state, hash(root) + ".auto.lock"), 60_000))!;
    await auto(root, state, { session: "b", activityText: piped + turn(`Session B went on. ${"b".repeat(3000)}`), now: later(31) });
    await running.release();
    expect(await auto(root, state, { ...mine, writers: [author], now: later(60) })).toMatchObject({ action: "run" });
    expect(author.prompts[2]).toContain("Session B went on.");
  }, 30_000);

  it("serves every host repository, measures sliding activity from the last record seen, and rebuilds for another base", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-host-state-");
    const parent = (await exec("git", ["-C", root, "rev-parse", "HEAD"])).stdout.trim();
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    await exec("git", ["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qam", "open policy"]);
    const head = (await exec("git", ["-C", root, "rev-parse", "HEAD"])).stdout.trim();
    // Each recorded turn is fixed once; windows over the journal overlap with identical records.
    const sizes = [0, 1000, 1000, 1000, 1000, 1000, 200, 3000];
    const records = sizes.map((size, index) => JSON.stringify({ role: "assistant", text: `turn ${index} ${"z".repeat(size)}`, ts: `2026-01-01T00:00:${String(index).padStart(2, "0")}Z` }));
    const window = (from: number, to: number) => records.slice(from, to + 1).join("\n") + "\n";
    const host = { trigger: "host" as const, config: AutoConfigSchema.parse({ base: "head" }), session: "s1", base: parent };
    const author = writer("muse", [brief()]);
    expect(await auto(root, state, { ...host, activityText: window(1, 5), writers: [author], now: later(0) })).toMatchObject({ action: "run" });
    expect((await readCheckpoint(state, root))?.base).toBe(parent);
    // One small new turn: below the activity floor, so nothing is collected.
    expect(await auto(root, state, { ...host, activityText: window(1, 6), now: later(20) })).toMatchObject({ reason: "no source or activity change since the last check" });
    // The window slides; only records after the last one seen count, not the whole window.
    const slid = window(2, 7);
    expect(await auto(root, state, { ...host, activityText: slid, now: later(40) })).toMatchObject({ action: "skip", reason: expect.stringContaining("heuristic judged") });
    const judged = (await readLedger(state, root)).filter((entry): entry is Extract<LedgerEntry, { kind: "decision" }> => entry.kind === "decision").at(-1)!;
    // Since the brief: turns 6 and 7 only (about 3.3 KB), not the whole 7 KB window.
    expect(judged.signals.newActivityBytes).toBeGreaterThan(3000);
    expect(judged.signals.newActivityBytes).toBeLessThan(3500);
    // A request over another base is rebuilt, whatever the gate would say.
    const rebuilt = writer("muse", [brief()]);
    expect(await auto(root, state, { ...host, base: head, activityText: slid, writers: [rebuilt], now: later(41) })).toMatchObject({ action: "run", reason: "full brief written by muse" });
    expect((await readCheckpoint(state, root))?.base).toBe(head);
  });

  it("warns after failures in a row across checkouts, ignores moved and cancelled runs, and clears on a success", async () => {
    const state = await scratch("jevcode-auto-state-");
    const roots = [await fixture(), await fixture(), await fixture(), await fixture()];
    for (const root of roots) await writeFile(path.join(root, "README.md"), "# Example\n\nChanged.\n");
    const failing = (message: string) => ({ writers: [writer("muse", [new Error(message)])] });
    await auto(roots[0]!, state, { ...failing("OpenCode exited with code 1"), now: later(0) });
    await auto(roots[1]!, state, { ...failing("OpenCode exited with code 1"), now: later(1) });
    await auto(roots[2]!, state, { ...failing("Source changed during review."), now: later(2) });
    await auto(roots[2]!, state, { ...failing("Briefing cancelled; no successful checkpoint was saved."), now: later(3) });
    expect(await healthWarning(state)).toBeNull();
    await auto(roots[2]!, state, { ...failing("OpenCode exited with code 1"), now: later(4) });
    expect(await healthWarning(state)).toMatch(/3 runs in a row.* since \d{4}-\d\d-\d\d \d\d:\d\d UTC\. Last success: unknown\.\nLast error: .*OpenCode exited with code 1/);
    await auto(roots[3]!, state, { now: later(5) });
    expect(await healthWarning(state)).toBeNull();
  }, 30_000);

  it("counts failures that different checkouts record at the same time", async () => {
    const state = await scratch("jevcode-auto-state-");
    await Promise.all([1, 2, 3].map(() => recordFailure(state, "OpenCode exited with code 1", new Date(start))));
    expect(await healthWarning(state)).toContain("3 runs in a row");
  });

  it("does not take a manual brief about other source for the automatic brief it replaced", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    await auto(root, state, { now: later(0) });
    const readme = await readFile(path.join(root, "README.md"), "utf8");
    await writeFile(path.join(root, "README.md"), "# Example\n\nTried another design.\n");
    await saveCheckpoint(state, root, async () => checkpointOf(await collectRepository({ repo: root }), brief()));
    // README.md is clean again, so the cheap key equals the one of the automatic brief.
    await writeFile(path.join(root, "README.md"), readme);
    expect(await described(state, root)).toContain("; 1 source file changed since.");
    expect(await auto(root, state, { judge: judge({ worthwhile: 0.9 }), now: later(30) })).toMatchObject({ action: "run" });
    expect(await described(state, root)).toContain("; up to date.");
  }, 30_000);

  it("says how old a stored brief is and how many source files changed since", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    await auto(root, state, {});
    const written = Date.parse((await readCheckpoint(state, root))!.generatedAt);
    const after = (minutes: number) => described(state, root, new Date(written + minutes * 60_000));
    expect(await after(5)).toBe("Written 5 min ago; up to date.");
    await exec("git", ["-C", root, "add", "-A"]);
    expect(await after(180)).toBe("Written 3 h ago; up to date.");
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => null;\n");
    await rm(path.join(root, "src/api/index.ts"));
    await auto(root, state, { writers: [writer("muse", [new Error("OpenCode exited with code 1")])], judge: judge({ worthwhile: 0.9 }), now: later(60) });
    expect(await after(180)).toBe("Written 3 h ago; 2 source files changed since. The last refresh failed; jevcode status shows why.");
  }, 30_000);

  it("reads a store written before briefs recorded a base, a checkout key or an origin", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    await auto(root, state, {});
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    await auto(root, state, { now: later(0) });
    const drop = async (suffix: string, keys: string[]) => {
      const file = path.join(state, hash(root) + suffix);
      const stored = JSON.parse(await readFile(file, "utf8"));
      for (const key of keys) delete stored[key];
      await writeFile(file, JSON.stringify(stored));
    };
    await drop(".json", ["base", "coverage", "inheritedFrom", "checkoutKey", "modes"]);
    await drop(".auto.json", ["brief"]);
    for (const file of await readdir(state)) if (/family|health/.test(file)) await rm(path.join(state, file));
    // It does not say which brief its last check was about, so the source is compared once.
    expect(await auto(root, state, { now: later(1) })).toMatchObject({ action: "skip", reason: "source matches the last brief" });
    expect(await auto(root, state, { now: later(2) })).toMatchObject({ action: "skip", reason: "no source or activity change since the last check" });
    expect(await described(state, root)).toContain("; up to date.");
    expect(await healthWarning(state)).toBeNull();
    await writeFile(path.join(root, "README.md"), "# Example\n\nRewritten.\n");
    expect(await auto(root, state, { judge: judge({ worthwhile: 0.9, scope: "update" }), now: later(30) })).toMatchObject({ action: "run", reason: "update brief written by muse" });
  }, 30_000);

  const commit = (root: string, message: string) => exec("git", ["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qam", message]);

  it("sends a moved comparison base through the debounce and the gate, and revises the change list for it", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    await auto(root, state, { now: later(0) });
    await commit(root, "open policy");
    const unused = writer("muse", [new Error("must not run")]);
    expect(await auto(root, state, { writers: [unused], now: later(1) })).toMatchObject({ action: "skip", reason: expect.stringContaining("only the comparison base moved") });
    await writeFile(path.join(root, "README.md"), "# Example\n\nOne line changed.\n");
    await commit(root, "docs");
    expect(await auto(root, state, { writers: [unused], now: later(2) })).toMatchObject({ action: "skip", reason: "last brief is under 10 minutes old" });
    expect(await auto(root, state, { writers: [unused], judge: judge({ worthwhile: 0.1, scope: "skip" }), now: later(30) })).toMatchObject({ action: "skip", reason: expect.stringContaining("jev judged") });
    expect(unused.prompts).toHaveLength(0);

    await writeFile(path.join(root, "README.md"), "# Example\n\nAnother line changed.\n");
    const sections = Object.fromEntries(["architecture", "review", "changes", "checks", "guidance", "unknowns", "diagrams"].map((name) => [`stale_${name}`, 0.1]));
    const transport = judge({ worthwhile: 0.9, scope: "update", ...sections });
    const updater = writer("muse", [brief()]);
    expect(await auto(root, state, { writers: [updater], judge: transport, now: later(60) })).toMatchObject({ action: "run", reason: "update brief written by muse" });
    expect(/stale sections: ([^.]*)/.exec(updater.prompts[0]!)?.[1]).toBe("changes, diagrams");
    expect(updater.prompts[0]).toContain("The comparison base moved since that brief");
    expect(transport.states[0]).toMatchObject({ comparisonBaseMoved: true });
    const decisions = (await readLedger(state, root)).filter((entry): entry is Extract<LedgerEntry, { kind: "decision" }> => entry.kind === "decision");
    expect(decisions.at(-1)!.reason).toContain("the comparison base moved");
  }, 30_000);

  it("starts a new worktree from its repository's newest brief, and briefs an unrelated or very different checkout in full", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    // Enough files that one edit leaves the worktree nearly identical.
    for (let index = 0; index < 8; index += 1) await writeFile(path.join(root, `src/api/route${index}.ts`), `export const route = ${index};\n`);
    await exec("git", ["-C", root, "add", "."]);
    await commit(root, "routes");
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    const cited = brief({ changes: [{ text: "The policy opened.", citations: [{ source: "patch:1", line: 6 }] }] });
    await auto(root, state, { writers: [writer("muse", [cited])], now: later(0) });
    const worktree = async (name: string) => {
      const target = path.join(await scratch("jevcode-worktree-"), name);
      await exec("git", ["-C", root, "worktree", "add", "-q", "--detach", target]);
      await writeFile(path.join(target, "README.md"), `# Example\n\nWork in ${name}.\n`);
      return target;
    };

    const first = await worktree("first");
    const unused = writer("muse", [new Error("must not run")]);
    const quiet = judge({ worthwhile: 0.1, scope: "skip" });
    expect(await auto(first, state, { writers: [unused], judge: quiet, now: later(30) })).toMatchObject({ action: "skip", reason: expect.stringContaining("jev judged") });
    expect(unused.prompts).toHaveLength(0);
    // The gate weighs only what this worktree changed.
    expect(quiet.states[0]).toMatchObject({ changedSinceBrief: ["README.md", "src/auth/policy.ts"] });
    const inherited = (await readCheckpoint(state, first))!;
    expect(inherited).toMatchObject({ repo: first, inheritedFrom: root, generatedAt: (await readCheckpoint(state, root))!.generatedAt });
    const shown = await readFile(path.join(state, `${hash(first)}.md`), "utf8");
    expect(shown).toContain(`](${path.join(first, "src/api/index.ts").split(path.sep).map(encodeURIComponent).join("/")}:1)`);
    expect(shown).toContain("written for another worktree of this repository");
    expect(shown).toContain("[^patch-1-6]: src/auth/policy.ts, line 6:");

    const updater = writer("muse", [brief()]);
    expect(await auto(await worktree("second"), state, { writers: [updater], judge: judge({ worthwhile: 0.9, scope: "update" }), now: later(30) })).toMatchObject({ reason: "update brief written by muse" });

    const different = await worktree("different");
    await rm(path.join(different, "src/api"), { recursive: true });
    await writeFile(path.join(different, "src/auth/policy.ts"), "export const allowed = () => null;\n");
    const replacement = brief({ architecture: [], diagrams: [] });
    expect(await auto(different, state, { writers: [writer("muse", [replacement])], judge: judge({ worthwhile: 0.1, scope: "skip" }), now: later(30) })).toMatchObject({ reason: "full brief written by muse" });

    const unrelated = await fixture();
    await writeFile(path.join(unrelated, "README.md"), "# Example\n\nAnother repository.\n");
    expect(await auto(unrelated, state, { judge: judge({ worthwhile: 0.1, scope: "skip" }), now: later(30) })).toMatchObject({ reason: "full brief written by muse" });
  }, 30_000);

  it("stores no inherited brief when the run is cancelled, its source changes or its lock is taken over during the gate", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    // Enough files that one edit leaves a worktree nearly identical.
    for (let index = 0; index < 8; index += 1) await writeFile(path.join(root, `src/api/route${index}.ts`), `export const route = ${index};\n`);
    await exec("git", ["-C", root, "add", "."]);
    await commit(root, "routes");
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    await auto(root, state, { now: later(0) });
    const events: [string | null, (at: { target: string; lock: string; stop: AbortController }) => unknown][] = [
      ["cancelled", ({ stop }) => stop.abort()],
      ["Source changed during review", ({ target }) => writeFile(path.join(target, "src/auth/policy.ts"), "export const allowed = () => null;\n")],
      ["another run took over", ({ lock }) => takeOver(lock)],
      [null, () => {}],
    ];
    for (const [reason, happen] of events) {
      const target = path.join(await scratch("jevcode-worktree-"), "copy");
      await exec("git", ["-C", root, "worktree", "add", "-q", "--detach", target]);
      const stop = new AbortController();
      const quiet = judge({ worthwhile: 0.1, scope: "skip" });
      const gate: JevTransport = { async systemOne(request) { await happen({ target, lock: path.join(state, hash(target) + ".auto.lock"), stop }); return quiet.systemOne(request); } };
      expect(await auto(target, state, { judge: gate, signal: stop.signal, now: later(30) })).toMatchObject({ action: reason === null ? "skip" : "failed", reason: expect.stringContaining(reason ?? "jev judged") });
      const stored = (await readdir(state)).filter((file) => file.startsWith(hash(target)) && /\.(json|md)$/.test(file) && !file.includes("auto"));
      expect(stored).toEqual(reason === null ? [`${hash(target)}.json`, `${hash(target)}.md`] : []);
    }
  }, 30_000);

  it("notices a change to a quoted file that the source scan leaves out", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    const large = path.join(root, "src/table.ts");
    const table = (first: string) => `export const first = "${first}";\n${"// padding line\n".repeat(80_000)}`;
    await writeFile(large, table("a"));
    await exec("git", ["-C", root, "add", "."]);
    await commit(root, "table");
    await writeFile(large, table("b"));
    const author = writer("muse", [brief()]);
    const supported = judge({ worthwhile: 0.9 });
    const editing: JevTransport = { async systemOne(request) { await writeFile(large, table("c")); return supported.systemOne(request); } };
    expect(await auto(root, state, { writers: [author], judge: editing, now: later(0) })).toMatchObject({ action: "failed", reason: expect.stringContaining("Source changed during review") });
    expect(author.prompts[0]).toContain('+export const first = \\"b\\";');
    expect(await readCheckpoint(state, root)).toBeNull();

    expect(await auto(root, state, { now: later(30) })).toMatchObject({ action: "run" });
    expect(await described(state, root)).toContain("; up to date.");
    await writeFile(large, table("d"));
    expect(await described(state, root)).toContain("; 1 source file changed since.");
    expect(await auto(root, state, { judge: judge({ worthwhile: 0.9 }), now: later(60) })).toMatchObject({ action: "run" });
  }, 30_000);

  it("notices the first change to a file that the source scan leaves out", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    const large = path.join(root, "src/table.json");
    const table = (first: string) => `{"first":"${first}"${" ".repeat(2 * 1024 * 1024)}}\n`;
    await writeFile(large, table("a"));
    await exec("git", ["-C", root, "add", "."]);
    await commit(root, "table");
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    const supported = judge({ worthwhile: 0.9 });
    const editing: JevTransport = { async systemOne(request) { await writeFile(large, table("b")); return supported.systemOne(request); } };
    expect(await auto(root, state, { judge: editing, now: later(0) })).toMatchObject({ action: "failed", reason: expect.stringContaining("Source changed during review") });
    expect(await readCheckpoint(state, root)).toBeNull();

    await writeFile(large, table("a"));
    expect(await auto(root, state, { now: later(30) })).toMatchObject({ action: "run" });
    expect(await described(state, root)).toContain("; up to date.");
    await writeFile(large, table("b"));
    expect(await described(state, root)).toContain("; 1 source file changed since.");
    expect(await auto(root, state, { now: later(60) })).toMatchObject({ action: "skip", reason: expect.stringContaining("heuristic judged a refresh not worthwhile") });
    await commit(root, "a new table");
    expect(await described(state, root)).toContain("; 1 source file changed since.");
    await writeFile(large, table("a"));
    expect(await described(state, root)).toContain("; up to date.");
  }, 30_000);

  it("does not call a brief up to date when a changed file outside the scan has no record of what it held", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    const large = path.join(root, "src/table.json");
    await writeFile(large, " ".repeat(2 * 1024 * 1024));
    await exec("git", ["-C", root, "add", "."]);
    await commit(root, "table");
    // Enough changes to fill the space for excerpts, so that the large file gets none.
    for (let index = 0; index < 30; index += 1) await writeFile(path.join(root, `src/a${index}.ts`), `export const a${index} = 1;\n`);
    await writeFile(large, "x".repeat(2 * 1024 * 1024));
    await auto(root, state, { now: later(0) });
    await exec("git", ["-C", root, "add", "-A"]);
    expect(await described(state, root)).toContain("; up to date.");

    const file = path.join(state, hash(root) + ".json");
    const stored = JSON.parse(await readFile(file, "utf8")) as { quoted: Record<string, string>; recordsUnscanned?: true; base: string | null };
    expect(stored.quoted["src/table.json"]).toBeDefined();
    // The commit that the brief was compared with is gone, for example after a force push.
    await writeFile(file, JSON.stringify({ ...stored, base: "0".repeat(40) }));
    expect(await described(state, root)).toContain("; up to date.");
    // The version before kept no record of this file.
    delete stored.quoted["src/table.json"];
    delete stored.recordsUnscanned;
    for (const base of [stored.base, "0".repeat(40), undefined]) {
      await writeFile(file, JSON.stringify({ ...stored, base }));
      expect(await described(state, root)).toContain("; 1 source file may have changed since.");
    }
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    expect(await described(state, root)).toContain("; 1 source file changed since, and 1 more may have.");
  }, 30_000);

  it("compares the kind and the executable bit of a file as Git sees them", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    const script = path.join(root, "deploy.sh");
    await writeFile(script, "echo deploy\n");
    await exec("git", ["-C", root, "add", "."]);
    await commit(root, "script");
    await chmod(script, 0o755);
    const author = writer("muse", [brief()]);
    const supported = judge({ worthwhile: 0.9 });
    const restoring: JevTransport = { async systemOne(request) { await chmod(script, 0o644); return supported.systemOne(request); } };
    expect(await auto(root, state, { writers: [author], judge: restoring, now: later(0) })).toMatchObject({ action: "failed", reason: expect.stringContaining("Source changed during review") });
    expect(author.prompts[0]).toContain("new mode 100755");
    expect(await readCheckpoint(state, root)).toBeNull();

    // A new script counts as well, before and after it is committed.
    const fresh = path.join(root, "release.sh");
    await writeFile(fresh, "echo release\n", { mode: 0o755 });
    await chmod(script, 0o755);
    expect(await auto(root, state, { now: later(30) })).toMatchObject({ action: "run" });
    await exec("git", ["-C", root, "add", "."]);
    expect(await described(state, root)).toContain("; up to date.");
    await chmod(fresh, 0o644);
    expect(await described(state, root)).toContain("; 1 source file changed since.");
    await chmod(script, 0o644);
    expect(await described(state, root)).toContain("; 2 source files changed since.");
    // Git does not look at the bit any more, so nothing of the two is a change for it.
    await exec("git", ["-C", root, "config", "core.fileMode", "false"]);
    expect(await described(state, root)).toContain("; up to date.");
  }, 30_000);

  it("makes the last checks after it has waited for the stored brief", async () => {
    const events: [string, (at: { root: string; stop: AbortController }) => unknown][] = [
      ["cancelled", ({ stop }) => stop.abort()],
      ["Source changed during review", ({ root }) => writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => null;\n")],
    ];
    for (const [reason, happen] of events) {
      const root = await fixture();
      const state = await scratch("jevcode-auto-state-");
      await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
      const stop = new AbortController();
      let running: Promise<unknown> = Promise.resolve();
      await withLock(path.join(state, hash(root) + ".json.lock"), async () => {
        running = auto(root, state, { signal: stop.signal, now: later(0) });
        // Without a claim check the run needs far less than this to reach the lock.
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        await happen({ root, stop });
      });
      expect(await running).toMatchObject({ action: "failed", reason: expect.stringContaining(reason) });
      expect(await readCheckpoint(state, root)).toBeNull();
    }
  }, 30_000);

  it("never answers a request for a base with a brief over another or an unknown one", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    const cli = new URL("../dist/cli.js", import.meta.url).pathname;
    const env = { ...process.env, JEVCODE_BRIEFING: "", XDG_CONFIG_HOME: await scratch("jevcode-config-"), JEV_API_KEY: "", TYPESAFE_API_KEY: "" };
    const ask = async (base: string) => JSON.parse((await exec(process.execPath, [cli, "auto", "--format", "json", "--base", base, "--repo", root, "--state-dir", state], { env })).stdout) as { decision: { action: string }; brief: unknown };
    const parent = (await exec("git", ["-C", root, "rev-parse", "HEAD"])).stdout.trim();
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    await commit(root, "open policy");
    await auto(root, state, { base: parent, now: later(0) });
    // Another run holds the lock, so each request gets what is stored.
    const running = (await acquireLock(path.join(state, hash(root) + ".auto.lock"), 60_000))!;
    expect(await ask("HEAD~1")).toMatchObject({ decision: { action: "coalesced" }, brief: { summary: brief().summary } });
    expect(await ask("HEAD")).toMatchObject({ decision: { action: "coalesced" }, brief: null });
    await expect(ask("missing")).rejects.toMatchObject({ stderr: expect.stringContaining("Check the repository and revision") });

    const file = path.join(state, hash(root) + ".json");
    const { base: _base, ...unknown } = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify(unknown));
    expect(await ask("HEAD~1")).toMatchObject({ brief: null });
    await running.release();
    expect(await auto(root, state, { base: parent, now: later(1) })).toMatchObject({ action: "run" });
    expect((await readCheckpoint(state, root))?.base).toBe(parent);
  }, 30_000);

  it("shows the stored brief with its own age, whatever an older version left beside it", async () => {
    const root = await fixture();
    const state = await scratch("jevcode-auto-state-");
    const at = (suffix: string) => path.join(state, hash(root) + suffix);
    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => true;\n");
    await chmod(path.join(root, "src/auth/policy.ts"), 0o755);
    await auto(root, state, { now: later(0) });
    // The store of the version before: the snapshot and the rendered brief in files of their own, and no file modes.
    const { snapshot, quoted: _quoted, modes: _modes, base: _base, checkoutKey: _key, ...old } = JSON.parse(await readFile(at(".json"), "utf8"));
    await writeFile(at(".json"), JSON.stringify(old));
    await writeFile(at(".snapshot.json"), JSON.stringify({ head: null, files: snapshot }));
    await writeFile(at(".md"), "A brief from another run.\n");
    const show = async () => (await exec(process.execPath, [new URL("../dist/cli.js", import.meta.url).pathname, "show", "--repo", root, "--state-dir", state])).stdout;
    expect(await show()).toMatch(/^Written just now; up to date\.\n\nThe API delegates[^\n]*\n\nRepository: [^\n]* · Base: unknown · /);

    await writeFile(path.join(root, "src/auth/policy.ts"), "export const allowed = () => null;\n");
    const gate = judge({ worthwhile: 0.9, scope: "full" });
    expect(await auto(root, state, { judge: gate, writers: [writer("muse", [brief({ summary: "The policy denies by default." })])], now: later(30) })).toMatchObject({ action: "run" });
    // Compared with the snapshot, not with the committed file.
    expect(gate.states[0]).toMatchObject({ changes: [{ path: "src/auth/policy.ts", lines: ["+ export const allowed = () => null;", "- export const allowed = () => true;"] }] });
    expect(await show()).toContain("; up to date.\n\nThe policy denies by default.");
    expect(await readFile(at(".md"), "utf8")).toContain("The policy denies by default.");
  }, 30_000);

  it("reads hook payloads", async () => {
    expect(parseHookPayload(JSON.stringify({ cwd: "/work/repo", transcript_path: "/work/.sessions/a.jsonl", session_id: "s1", hook_event_name: "Stop" }), "/fallback")).toEqual({ cwd: "/work/repo", transcript: "/work/.sessions/a.jsonl", session: "s1" });
    expect(parseHookPayload("not json", "/fallback")).toEqual({ cwd: "/fallback", transcript: null, session: null });
    expect(parseHookPayload(JSON.stringify({ cwd: "relative", transcript_path: "also-relative" }), "/fallback")).toEqual({ cwd: "/fallback", transcript: null, session: null });
  });
});
