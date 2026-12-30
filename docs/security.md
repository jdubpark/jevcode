# Jevcode Security Checklist (SPEC §12)

Status: verified 2026-09-19, stabilization pass (T9-4).

| # | SPEC §12 item | Status | Evidence | Notes |
|---|---|---|---|---|
| 1 | Renderer sandbox: `contextIsolation`, `sandbox`, no `nodeIntegration`, `webSecurity`. Preload exposes only `window.jevcode` | PASS | `apps/desktop/src/main/index.ts` (webPreferences: `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, `webSecurity: true`). `apps/desktop/src/preload/index.ts` exposes exactly one `contextBridge.exposeInMainWorld("jevcode", api)` with the allowlisted API surface | |
| 2 | Every `ipcMain.handle` validates payloads and verifies the sender | PASS | `apps/desktop/src/main/ipc.ts`: all channels register through `handle()` which runs `assertTrustedSender` (`senderFrame` URL must be `file:`) then `parseToMain(channel, raw)` (zod). Unknown channels are rejected by the registry (`apps/desktop/src/shared/ipc-registry.ts`). Outbound messages pass `parseFromMain`. Covered by `src/shared/ipc-registry.test.ts` and `src/shared/api.test.ts` | |
| 3 | Repo boundary: watcher/git reject paths outside the repo root | PASS | `packages/evidence-engine/src/collectors/file-watcher.ts`: `toRelativePath` returns null and increments `violations` for paths outside the root. Tests in `file-watcher.test.ts` cover traversal rejection. Git operations run with `-C <repoPath>` through one runner (see "Git settings inside a repository") | |
| 4 | Model-context redaction before any Jev/System-2 call. Counts in telemetry | PASS | `apps/desktop/src/main/pipeline/redactor.ts` (`redactText`/`redactEvidenceFact`, see "Redaction details"). Applied in `jev-stage.ts` to the task prompt, every evidence fact, and every change-unit title/intent before Jev input assembly. Redaction counts are emitted as `redaction` telemetry events via `pipeline-runtime.ts`. Unit tests in `redactor.test.ts` | Fixed in this pass: capture-group substitution was emitting literal `$1`. The `.env` rule over-matched unrelated lines. JWT minimum segment length missed degenerate tokens |
| 5 | Command logging: every PTY command line stored in `commands` with `isDestructive` | PASS | `packages/storage` `commands` table with `isDestructive` column. `packages/evidence-engine/src/collectors/commands.ts` classifies destructive commands (`destructive.test.ts`). `pipeline-runtime.ts` now calls `db.recordCommand` for every ingested `command_executed` fact (replay + live evidence paths). Asserted in `pipeline-runtime.test.ts` | Fixed in this pass: `recordCommand` existed but nothing called it |
| 6 | `json-render` specs validated against a closed catalog before render | PASS | The catalog is closed: `packages/ui-catalog` registers exactly the 11 SPEC §9.2 components (no dynamic registration). The compiler refuses unknown components/actions (`assertKnownSecondaryViews`/`assertKnownActions`, tested in `packages/ui-compiler`). `ui:spec`/`ui:specPatch` IPC payloads are zod-validated against `JsonRenderSpecSchema` (`packages/contracts/src/ipc.ts`). On receive, the renderer re-validates every spec/patch with `validateIncomingSpec`/`validateIncomingPatch` (`packages/ui-catalog/src/catalog-validation.ts`): a zod structural check plus a component-name check against `CATALOG_COMPONENT_NAMES`. Invalid payloads are dropped and logged, never rendered (`WorkspaceHost.tsx`). Covered by `packages/ui-catalog/src/catalog-validation.test.ts` | |
| 7 | Trace viewer reads are read-only and bounded (trace viewer design spec, R5 and D9) | PASS | `apps/desktop/src/main/trace-ipc.ts` registers `trace:listSessions`, `trace:rows` and `trace:payloads` through the same `handle()` wrapper (sender check, then zod bounds from `src/shared/local-channels.ts`: `limit <= 500`, `limit <= 5000`, 1 to 50 `seqs`). The handlers receive only a `TraceService` over `openTraceReader` (`packages/storage/src/trace-reader.ts`), a second SQLite connection with `PRAGMA query_only = ON`, so they cannot reach the runtime, the instruction router, Jev or the network. Main holds at most one prefetched `trace:rows` page per sender for at most 1 s (same session, `afterSeq` and limit as the sender's previous page, served behind the UNKNOWN_SESSION check), so it exposes nothing the sender could not read directly. A `trace:rows` page stops after 2 MiB of stored payload, and a string over 16 KiB of UTF-8 is clipped to a 4 KiB head and a 12 KiB tail; a `git_hunk`'s `diff.text`, already redacted and capped at 32 KiB when stored, passes whole. `trace.json` bundles (`replay`, `replay export`) pass every whole payload string through `redactText` before that clip, so a secret cannot straddle a cut, map the home directory to `~` and are written with mode 0600 (`apps/desktop/src/main/trace-bundle.ts`). Covered by `packages/storage/src/trace-reader.test.ts` (writes throw), `apps/desktop/src/main/trace-ipc.test.ts` (a pending instruction stays pending; event count, `lastEventSeq` and the database files are unchanged), `trace-bundle.test.ts` (a private key across the 4 KiB head cut leaves no key line) and `replay/cli-entry.test.ts` | The viewer lists sessions from every repository by design. Bundles stay on this machine; sharing them is out of scope for v1 |
| 8 | Trace window cannot reach write, agent, session, repo or telemetry channels | PASS | `apps/desktop/src/main/trace-allowlist.ts` (`isChannelAllowed`): the ipc.ts `handle` wrapper classifies `event.sender.id` as main, trace (recorded by `trace-window.ts` before `loadFile`) or other before zod parsing. A trace window may invoke only `trace:listSessions`, `trace:rows`, `trace:payloads` and `trace:requestChanges`; `trace:open` and every non-trace channel need the main window; `trace:requestChanges` needs a trace window, and only for the session that window shows (`sessionForSender`); anything else gets `UNTRUSTED_SENDER`. Trace windows share the main window's `webPreferences` (`sharedWebPreferences`), block `will-navigate`, deny `window.open` and load `trace.html` under the same CSP. `trace:requestChanges` only focuses the main window and pushes `composer:prefill`; it never sends an instruction. Covered by `trace-allowlist.test.ts`, `trace-window.test.ts`, `trace-window-ipc.test.ts`, `smoke.test.ts` and the extended smoke | `assertTrustedSender` still accepts any `file:` URL (separate PR, spec §14) |

## Redaction details

The rules live in `packages/evidence-engine/src/redactor.ts` and `named-values.ts`. The desktop app and the repository
briefing agent share them.

- Shapes, matched first wherever they appear: AWS access key IDs, JWT, PEM private keys, GitHub,
  GitLab, Slack, npm, PyPI, Docker and Hugging Face tokens, OpenAI, Anthropic, Stripe, Google and
  SendGrid keys, Slack and Discord webhook URLs, `Bearer` and `Basic` values, `curl -u name:password`,
  passwords in URLs, and `aws_secret_access_key`.
- Named values, matched second: the value of a key that ends in password, passphrase, secret, token,
  or an API, private, access, signing or encryption key. The key may be quoted, snake_case, kebab-case
  or camelCase, and the value may follow `:`, `=`, `:=`, `=>` or a command-line flag. This covers YAML,
  JSON (also inside an encoded string), source code and shell commands.
- A named value is hidden whole, over all the lines its format gives it: YAML block, folded, plain and
  quoted text, TOML and Python long strings, lines that end in a backslash, here-documents, joined
  strings and lists. The line count does not change. In a diff the old and the new file are followed
  on their own, and the heading of a hunk counts as the line before it.
- Environment lines: any uppercase name that contains KEY, TOKEN, SECRET or PASSWORD, also after a line
  number, a `file:line:` prefix, a diff or list marker, or `export`.
- A configuration file (YAML, JSON, TOML, `.env`, `.properties`, INI, also as `.example` and the like) holds
  no code. Only an empty value, a whole `true`, `false` or `null`, and a whole reference such as
  `${DB_PASSWORD}` stay visible under a secret key. A number is hidden too.
- A `.properties` file is read by the rules of `java.util.Properties`: the key ends at `=`, `:` or white space, it can hold
  escapes, and the key, the separator and the value can each go on after a backslash at the end of the line. Quotes and
  comment signs mean nothing in a value. A setting that is commented out counts too.
- In any other file, and in text without a file name such as command output, code stays readable. A type
  (`password: string`), a call (`token = getToken()`), a property (`process.env.API_KEY`) and an identifier
  that punctuation ends (`{ token: accessToken }`) are not values. A value is code only when all of it is:
  `true!x`, `getToken() x` and `${NAME}x` are hidden, and so is a sentence behind the key. Text in quotes
  inside code is hidden on its own. When the rules cannot tell code from a literal, they redact.
- Known limits: outside a configuration file, a secret that is made only of words and looks like code
  (`password = open(sesame)`, `{ token: sesame }`) stays visible. So do a secret under a key with another name
  and a secret in prose ("the password is …"). A mapping under a secret key is judged by its own keys, so
  `password:` with `value: …` below it stays visible. In a file that is not a configuration file, a name such
  as `STRIPE_KEY` counts in an environment line, not inside `{…}` or after `const`. A hunk that starts
  inside a value, with its key neither in the hunk nor in the heading, says nothing about that value.
- Redacted spans are replaced with `[REDACTED:<kind>]`, and a second pass shows nothing new. Rows stored
  before a rule existed keep the text they were stored with. The per-call count is aggregated into a `redaction` telemetry event.
- Secrets are never logged: jev-router constructs the TypeSafe SDK with `logLevel: "off"` and never logs the API key (typesafe-spike, §1). The redaction pipeline runs upstream of jev-router (typesafe-spike, §6.3).

## Git settings inside a repository

A repository can carry settings that make ordinary Git start a program. The desktop app, the codebase
map and the repository briefing agent run Git without a person asking, so every call goes through
`runGit` in `packages/evidence-engine/src/git-run.ts`. It turns off hooks, fsmonitor, pagers, external
diff and text conversion, signature checks, lazy fetches in a partial clone, and the content filters
that the repository, its worktree or an included file defines. It refuses a committed folder that is
laid out like a bare repository, and it drops inherited `GIT_*` variables. `git-run.test.ts` arms each
route with a harmless program and checks that it does not start.

- Filters in the user's own Git configuration stay on, so Git LFS keeps working. After
  `git lfs install --local`, LFS files can show as modified.
- Git would enter a submodule with the submodule's own settings, so uncommitted edits inside a
  submodule are not reported. A moved submodule commit is.

## Known v0 bounds (explicit SPEC §3.7 decisions, not gaps)

- The agent process runs as the user's own account with cwd pinned to the repo root. No sandboxing in v0. Codex is spawned with `--dangerously-bypass-approvals-and-sandbox` by default (`packages/agent-codex/src/codex-adapter.ts`, `DEFAULT_SANDBOX_ARGS`), which is the documented v0 posture: the agent inherits the user's permissions. Override the sandbox args with the `JEVCODE_CODEX_SANDBOX_ARGS` env var (space-separated args, where an empty string disables the bypass flag). The `session:start` IPC payload accepts an optional `approvalMode` (`default` | `never` | `on-failure`) that maps to codex `approval_policy` config flags. The default is unchanged. Sandbox-args resolution is covered by `packages/agent-codex/src/codex-adapter.test.ts` ("resolves sandbox args...").
- Jevcode does not intercept arbitrary PTY commands in v0. Destructive-command surfacing applies to agent-initiated commands that reach the evidence pipeline.
