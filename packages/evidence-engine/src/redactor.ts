import type { EvidenceFact, GitHunkDiff } from "@jevcode/contracts";
import { diffBytes, diffHash } from "./diff.js";

export interface RedactionResult {
  text: string;
  count: number;
}

interface RedactionRule {
  kind: string;
  pattern: RegExp;
  replacement: string;
}

// Already-redacted guard (spec §4.3 rule 4): placed before a rule's value part,
// so a value an earlier rule replaced is not counted again and a second pass
// over redacted text is a no-op. The optional quote covers value classes that
// admit one: `api_key: "sk-proj-…"` is caught by provider_key, and token then
// sees `"[REDACTED:provider_key]"`.
const UNREDACTED = String.raw`(?!["'\x60]?\[REDACTED:)`;

// Specific token shapes. They run before the named-value scan below, which then
// skips the value through the guard, so each secret is counted once.
const RULES: readonly RedactionRule[] = [
  {
    kind: "aws_key",
    pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED:aws_key]",
  },
  {
    kind: "jwt",
    pattern: /\beyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\b/g,
    replacement: "[REDACTED:jwt]",
  },
  {
    kind: "private_key",
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED:private_key]",
  },
  {
    kind: "github_token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
    replacement: "[REDACTED:github_token]",
  },
  {
    kind: "slack_token",
    pattern: /\b(?:xox[abposr]|xapp)-[A-Za-z0-9-]{10,}/g,
    replacement: "[REDACTED:slack_token]",
  },
  {
    // The path of an incoming webhook is the credential.
    kind: "webhook",
    pattern:
      /(https:\/\/(?:hooks\.slack(?:-gov)?\.com\/(?:services|workflows|triggers)|(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks)\/)[\w/-]+/g,
    replacement: "$1[REDACTED:webhook]",
  },
  {
    kind: "provider_key",
    pattern:
      /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|[rs]k_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9+/]{24,}|AIza[0-9A-Za-z_-]{35}|gl(?:pat|dt|rt|cbt|ptt|ft|soat|agent)-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36,}|hf_[A-Za-z0-9]{30,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|dckr_pat_[A-Za-z0-9_-]{20,}|pypi-[A-Za-z0-9_-]{40,})(?![A-Za-z0-9])/g,
    replacement: "[REDACTED:provider_key]",
  },
  {
    kind: "bearer",
    pattern: new RegExp(String.raw`\b(Bearer)\s+${UNREDACTED}[A-Za-z0-9._~+\/=-]{16,}`, "g"),
    replacement: "$1 [REDACTED:bearer]",
  },
  {
    // Base64 of user:password. Outside an Authorization header it needs a digit
    // or padding, so "Basic authentication" stays.
    kind: "basic_auth",
    pattern: new RegExp(
      String.raw`(\bauthorization\\*["'\x60]?[ \t]*[:=,][ \t]*\\*["'\x60]?Basic[ \t]+|\bBasic[ \t]+(?=[A-Za-z0-9+\/]*[0-9=]))${UNREDACTED}[A-Za-z0-9+\/_-]{8,}={0,2}`,
      "gi",
    ),
    replacement: "$1[REDACTED:basic_auth]",
  },
  {
    // curl -u name:password. Numeric ids (docker run -u 1000:1000) and
    // environment references stay.
    kind: "password",
    pattern: new RegExp(
      String.raw`((?:^|[ \t])(?:-[A-Za-z]{0,6}u|--(?:proxy-)?user)(?:[ \t]+|=)["']?[^\s:"'$]{1,128}:)${UNREDACTED}(?!\d+(?!\S)|\$)[^\s"']+`,
      "gm",
    ),
    replacement: "$1[REDACTED:password]",
  },
  {
    kind: "url_credential",
    pattern: new RegExp(
      String.raw`\b([a-z][a-z0-9+.-]*:\/\/[^\s:\/@]*:)${UNREDACTED}[^\s@\/]+@`,
      "gi",
    ),
    replacement: "$1[REDACTED:url_password]@",
  },
  {
    kind: "aws_secret",
    pattern: new RegExp(
      String.raw`\b(aws_secret_access_key)\s*[:=]\s*${UNREDACTED}[A-Za-z0-9\/+=]{40}`,
      "gi",
    ),
    replacement: "$1=[REDACTED:aws_secret]",
  },
];

// ---------------------------------------------------------------------------
// Named values: `password: x`, `"client_secret": "x"`, `dbPassword = "x"`,
// `DB_PASSWORD=x`, `--token x`. The key decides whether a value is a secret and
// the value's shape decides whether it is a literal or code, so source such as
// `password: string` and `token = getToken()` stays readable. When the two
// cannot be told apart, the value is redacted.
// ---------------------------------------------------------------------------

const NAMED = /(?<![\w-])[\w-]*(?:pass|pwd|secret|token|key)[\w-]*/gi;
const PASSWORD_KEY = /(?:password|passwd|passphrase|pwd)$/i;
const PASS_KEY = /(?:_pass|[a-z0-9]Pass|_PASS)$/;
const TOKEN_KEY =
  /(?:secret|token|(?:api|private|access|secret|signing|encryption|auth|master|account|role)[_-]?key)$/i;
const ENV_KEY = /^[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD)[A-Z0-9_]*$/;
// Environment names with their own label, kept from the first version of the rules.
const PLAIN_ENV_KEY =
  /^(?:PASSWORD|PASSWD|PWD|TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|API_?KEY|SECRET)$/;

// After the key: its closing quote or bracket, then a typed declaration
// (`: string =`), another operator, or the space of a command-line flag.
const OPERATOR =
  /\\*["'`]?\]?(?:[ \t]*(\??(?::|[ \t])[ \t]*(?:&?(?:string|str|String)|Optional\[str\]|[A-Z]\w*)(?:[ \t]*\|[ \t]*(?:null|undefined|None))?[ \t]*=(?![=>])|:=|=>|={1,3}|!==?|\??:(?!:))[ \t]*|[ \t]+)/y;
// What may precede a key that starts its line: a file name and line number from
// a numbered read or a search, a diff or list marker, `export` and a quote.
const LINE_LEAD =
  /^(?:[^\s=]*[:-])?(?:[ \t]*L?\d+[ \t]*[→:|-]?)?[ \t+\-#/*>]*(?:(?:export|set|ENV|ARG)[ \t]+)?["'`]?$/;

const TYPE_WORD =
  /^(?:string|str|String|number|boolean|bool|int|float|bytes|bigint|symbol|object|any|unknown|never|void|null|undefined|nil|None|true|false|True|False)(?![\w-])/;
// `${NAME}`, `$NAME`, `${{ secrets.NAME }}`, `{{ name }}`, `$(command)`, `<your-token>`.
// A `${NAME:-default}` carries a literal, so it is not a reference.
const REFERENCE =
  /^(?:(?:[Bb]earer|[Bb]asic|token)[ \t]+)?(?:\$\{\{?[\w.()[\]?! ]*\}?\}|\{\{[^{}"']*\}\}|\$[A-Z_]\w*|\$\([^)]*\)|<[^<>]+>)(?=$|[\s,;)}\]"'`&])/;
const PATH = String.raw`[A-Za-z_$][\w$]*(?:(?:\?\.|!?\.|::|->)#?[A-Za-z_$][\w$]*)*`;
const CALL = new RegExp(
  String.raw`^(?:(?:await|new|typeof)[ \t]+)?${PATH}[!?]?\.?(?:\((?:.*\)|[ \t]*$)|\[["'\x60\w$. ]+\]|<[\w \t,.|[\]<>]+>)|^await[ \t]+${PATH}`,
);
const DOTTED = /^[A-Za-z_$][\w$]*(?:(?:\?\.|!?\.|::|->)#?[A-Za-z_$][\w$]*)+[!?]?$/;
// A name made of words. The case of a random token changes far more often.
const NAME =
  /^[_$#]*(?:[A-Z][A-Z_]*|(?:[a-z]{2,16}|[A-Z][a-z]{2,15})(?:[A-Z][a-z]{2,15}|(?:ID|UR[IL]|API|HTTP|JWT|JSON|UI|DB|IO|IP)(?![a-z])|_[a-z]{1,16})*)$/;
const CODE_ROOT =
  /^(?:process|env|os|config|cfg|settings|options|opts|props|this|self|req|request|ctx|context|args|params|input|secrets|var|local|module|data|each)\b/;
const DECLARED = /\b(?:const|let|var|val|final)[ \t]+$|\b(?:this|self)\.$/;
const FLAG_PROSE =
  /^(?:flags?|options?|arguments?|args?|parameters?|is|to|and|or|for|with|when|if|from|in|on|as|was|are|must|should|can|via|value)(?=$|[\s.,)]*(?:\s|$))/;

type SecretKind = "password" | "token" | "env_value";

interface Replacement {
  start: number;
  end: number;
  text: string;
}

interface NamedValue {
  key: string;
  /** The value up to its first space or closing punctuation. */
  value: string;
  /** The value and what follows it on the line. */
  rest: string;
  password: boolean;
  /** Assigned by `const`, `let`, `this.` and the like, where a bare word is an identifier. */
  declared: boolean;
  /** `key=value` without spaces: a shell word, a URL or a connection string more often than code. */
  tight: boolean;
}

/** An unquoted value that a program names, declares or computes. */
function readsAsCode({ key, value, rest, password, declared, tight }: NamedValue): boolean {
  if (TYPE_WORD.test(rest) || CALL.test(rest)) return true;
  if (/^\d/.test(value)) return !password && /^\d{1,4}$/.test(value);
  if (declared) return true;
  const parts = value.replace(/[!?]$/, "").split(/[!?]?\.|::|->/);
  const wordy = parts.every((part) => NAME.test(part));
  const last = parts.at(-1) ?? "";
  const namesSecret = NAME.test(last) && (PASSWORD_KEY.test(last) || TOKEN_KEY.test(last));
  if (DOTTED.test(value)) {
    return CODE_ROOT.test(value) || namesSecret || (!password && wordy);
  }
  if (!/^[A-Za-z_$][\w$]*$/.test(value)) return false;
  if (value.toLowerCase() === key.toLowerCase() && value !== value.toUpperCase()) return true;
  const next = rest.slice(value.length);
  if (/^[ \t]*(?:\|\||\?\?|&&)/.test(next)) return true;
  const terminated = !tight && /^(?:[,;)}\]?](?=$|[\s,;)}\]])|[ \t]*[|&={}])/.test(next);
  const compound = /[a-z][A-Z]/.test(value);
  if (namesSecret && compound && (terminated || !password)) return true;
  if (password || value.length > 24) return false;
  return (
    (namesSecret && value.includes("_")) ||
    // A type name: `secret: SecretStore`.
    (!tight && compound && wordy && /^[A-Z]/.test(value)) ||
    // An identifier in an argument, property or statement: `token: value,`.
    (terminated && wordy && !ENV_KEY.test(key)) ||
    // A sentence: `token: the session token`.
    (!tight && /^[a-z]+$/.test(value) && /^ [a-z(]/.test(next))
  );
}

const isReference = (value: string): boolean => REFERENCE.exec(value)?.[0] === value;

/** The literal behind an environment lookup: `process.env.X || "literal"`, `getenv("X", "literal")`. */
function fallbackLiteral(rest: string): { from: number; to: number } | null {
  const match = /(?:\|\||\?\?|\bor\b|,)[ \t]*(["'`])/.exec(rest);
  if (match === null || match[1] === undefined) return null;
  const lookup = rest.slice(0, match.index);
  const comma = match[0].startsWith(",");
  if (comma && !/env|config|setting|\.get\(/i.test(lookup)) return null;
  const from = match.index + match[0].length;
  const to = rest.indexOf(match[1], from);
  // `secret: process.env.X, "timeout": 30`: outside a call the comma ends the value, and the string names the next property.
  const inCall = lookup.split(/[([{]/).length > lookup.split(/[)\]}]/).length;
  if (comma && !inCall && to > 0 && /^[ \t]*:/.test(rest.slice(to + 1))) return null;
  const literal = rest.slice(from, to < 0 ? rest.length : to);
  if (literal.trim() === "" || literal.startsWith("[REDACTED:") || isReference(literal)) return null;
  return { from, to: from + literal.length };
}

/**
 * The secret that follows the key ending at `keyEnd`, or null when there is none.
 * `lineEnd` is the end of the key's line. Only the first characters of a value
 * decide what it is, so one very long line costs no more than many short ones.
 */
function namedSecret(text: string, keyStart: number, keyEnd: number, lineEnd: number): Replacement | null {
  let start = keyStart;
  // `\nDB_PASSWORD=x` inside a JSON-encoded string: the escape is not part of the key.
  const escaped = text[start - 1] === "\\" && /[nrt]/.test(text[start] ?? "");
  if (escaped) start += 1;
  // `.env-3-DB_PASSWORD=x`: a search result's context line, not a dashed key.
  start += /^.*-\d+-(?=\w)/.exec(text.slice(start, keyEnd))?.[0].length ?? 0;
  const key = text.slice(start, keyEnd).replace(/^-+/, "");
  const password = PASSWORD_KEY.test(key) || PASS_KEY.test(key);
  const named = password || TOKEN_KEY.test(key);
  const env = ENV_KEY.test(key);
  if (!named && !env) return null;

  OPERATOR.lastIndex = keyEnd;
  const operator = OPERATOR.exec(text);
  if (operator === null) return null;
  const at = keyEnd + operator[0].length;
  const sign = operator[1]?.trim();
  const line = text.slice(at, lineEnd).trimEnd();
  const rest = line.slice(0, 1_000);
  if (rest === "" || /^(?:\\*["'`])?(?:(?:Bearer|Basic)[ \t]+)?\[REDACTED:/i.test(rest)) return null;

  const window = text.slice(Math.max(0, start - 400), start);
  const lineStart = window.lastIndexOf("\n") + 1;
  const before = window.slice(lineStart);
  const leads = escaped || ((lineStart > 0 || start <= 400) && LINE_LEAD.test(before));
  const flag = /(?:^|\s)$/.test(before) && text.startsWith("--", start);
  if (sign === undefined && !(flag && named && !FLAG_PROSE.test(rest))) return null;

  const kind: SecretKind = password ? "password" : named ? "token" : "env_value";
  const replace = (from: number, to: number): Replacement => ({
    start: at + from,
    end: at + to,
    text: `[REDACTED:${kind}]`,
  });

  const context: NamedValue = {
    key,
    value: /^[^\s,;)}\]]*/.exec(rest)?.[0] ?? "",
    rest,
    password,
    declared: sign !== undefined && /(?:^|[^=!])=$/.test(sign) && DECLARED.test(before),
    tight: operator[0] === "=",
  };

  // An environment line keeps only its name: `export  X = 'a b' # c` becomes `export  X=[…]`.
  if (env && leads && sign === "=" && !PLAIN_ENV_KEY.test(key)) {
    const literal = !/^["'`]/.test(rest);
    if (!password && /^\d{1,4}[;,]?$/.test(rest)) return null;
    if (/^[{[(]$/.test(rest) || isReference(rest.replace(/^(["'`])(.*)\1$/, "$2"))) return null;
    if (literal && readsAsCode({ ...context, password: true })) {
      const fallback = fallbackLiteral(rest);
      return fallback && replace(fallback.from, fallback.to);
    }
    return { start: keyEnd, end: at + line.length, text: "=[REDACTED:env_value]" };
  }

  const quote = /^[bfru@$]?(\\*)(["'`])/i.exec(rest);
  const comparison = sign !== undefined && /^(?:==|!=)/.test(sign);
  // A key such as STRIPE_KEY names a secret in an environment, and a storage key in code.
  if (!named) {
    const quotedKey = /["'`]/.test(operator[0]);
    const yaml = leads && sign === ":" && !line.endsWith(",");
    if (!(operator[0] === "=" || (quotedKey && quote !== null) || yaml)) return null;
    if (/^["'`]?\d{1,6}["'`]?,?$/.test(rest)) return null;
  }
  if (comparison && (quote === null || !password)) return null;
  // The second branch of `found ? "secret" : "secrets"` is not a mapping.
  if (sign === ":" && /\?[ \t]*["'`]$/.test(before)) return null;
  if (sign === "=>" && (quote === null || !/["'`]/.test(operator[0]))) return null;

  if (quote !== null && quote[2] !== undefined) {
    const from = quote[0].length;
    const mark = `${quote[1] ?? ""}${quote[2]}`;
    // `"Found token:", token`: this quote closes the string that holds the key.
    if (/^["'`][ \t]*(?:[,;)\]}](?=$|[\s,;)\]}])|\+[ \t])/.test(rest)) return null;
    let to = line.indexOf(mark, from);
    // Outside an escaped string, `\"` does not close the value.
    while (mark.length === 1 && to > 0 && line[to - 1] === "\\" && line[to - 2] !== "\\") {
      to = line.indexOf(mark, to + 1);
    }
    if (to < 0) to = line.length;
    const literal = line.slice(from, to);
    if (literal.trim() === "" || isReference(literal)) return null;
    if (TYPE_WORD.exec(literal)?.[0] === literal) return null;
    return replace(from, to);
  }

  // An opening bracket, a JSX expression, a YAML block marker or nothing at all.
  if (/^(?:[,;)\]}]|[{[(](?:$|[\s"'`{[(.)\]}]|[A-Za-z_$.]+[\s:)}\](,])|[|>][+-]?\d?$)/.test(rest)) return null;
  // A mapping or argument ends at its punctuation; a shell word or URL ends at a space.
  const property = sign !== undefined && sign.endsWith(":") && !leads;
  const word = (property ? /^(?:(?:Bearer|Basic)[ \t]+)?[^\s,;)}\]]+/i : /^(?:(?:Bearer|Basic)[ \t]+)?\S+/i).exec(rest)?.[0] ?? "";
  const value = word.replace(/[\\"'`,;)}\]]+$/, "");
  if (value === "" || REFERENCE.test(rest)) return null;
  const argument = flag || /[?&]$/.test(before);
  if (!argument && readsAsCode(context)) {
    const fallback = fallbackLiteral(rest);
    return fallback && replace(fallback.from, fallback.to);
  }
  // A password may hold spaces and punctuation, so on its own line it runs to the end.
  return replace(0, password && leads && sign !== undefined ? line.length : value.length);
}

function redactNamedValues(text: string): RedactionResult {
  let out = "";
  let copied = 0;
  let count = 0;
  let lineEnd = -1;
  NAMED.lastIndex = 0;
  for (let match = NAMED.exec(text); match !== null; match = NAMED.exec(text)) {
    const keyEnd = match.index + match[0].length;
    if (keyEnd > lineEnd) {
      const newline = text.indexOf("\n", keyEnd);
      lineEnd = newline < 0 ? text.length : newline;
    }
    const found = namedSecret(text, match.index, keyEnd, lineEnd);
    if (found === null) continue;
    out += text.slice(copied, found.start) + found.text;
    copied = found.end;
    count += 1;
    NAMED.lastIndex = found.end;
  }
  return { text: count === 0 ? text : out + text.slice(copied), count };
}

export function redactText(input: string): RedactionResult {
  let text = input;
  let count = 0;
  for (const rule of RULES) {
    let matched = 0;
    text = text.replace(rule.pattern, (...args) => {
      matched += 1;
      const captures = args.slice(1, args.length - 2) as string[];
      return rule.replacement.replace(
        /\$(\d)/g,
        (_sub, index) => captures[Number(index) - 1] ?? "",
      );
    });
    count += matched;
  }
  const named = redactNamedValues(text);
  return { text: named.text, count: count + named.count };
}

export function redactEvidenceFact(
  fact: EvidenceFact,
): { fact: EvidenceFact; count: number } {
  let count = 0;
  const redact = (value: string): string => {
    const result = redactText(value);
    count += result.count;
    return result.text;
  };
  switch (fact.type) {
    case "git_hunk":
      return { fact, count };
    case "file_changed":
      return { fact, count };
    case "symbol_delta":
      return { fact, count };
    case "dependency_change":
      return {
        fact: {
          ...fact,
          manifest: redact(fact.manifest),
          added: fact.added.map((entry) => ({ ...entry, name: redact(entry.name) })),
          removed: fact.removed.map((entry) => ({ ...entry, name: redact(entry.name) })),
        },
        count,
      };
    case "test_result":
      return {
        fact: {
          ...fact,
          command: redact(fact.command),
          failures: fact.failures.map((failure) => ({
            ...failure,
            message: redact(failure.message),
          })),
        },
        count,
      };
    case "command_executed":
      return {
        fact: { ...fact, command: redact(fact.command) },
        count,
      };
    case "revert_detected":
      return { fact, count };
  }
}

/** Stored diff text is capped at 32 KiB (UTF-8 bytes) (R3). */
export const DIFF_TEXT_CAP_BYTES = 32 * 1024;

// Basenames whose diff is never stored (spec §4.3 rule 3): R3's .env*, *.pem,
// *.key and id_rsa*, plus the other SSH private keys (their .pub halves stay
// visible), keystores and credential files.
const SECRET_BASENAMES: readonly RegExp[] = [
  /^\.env/i,
  /\.pem$/i,
  /\.key$/i,
  /^id_rsa/i,
  /^id_(?:ed25519|ecdsa|dsa)(?!.*\.pub$)/i,
  /\.(?:p12|pfx|jks|keystore)$/i,
  /^\.(?:npmrc|netrc|pgpass|pypirc)$/i,
  /^credentials$/i,
];

/**
 * True for files whose diff is never stored: .env*, *.pem, *.key, id_rsa*,
 * id_ed25519*, id_ecdsa* and id_dsa* except *.pub, *.p12, *.pfx, *.jks,
 * *.keystore, .npmrc, .netrc, .pgpass, .pypirc and credentials (such as
 * ~/.aws/credentials).
 */
export function isSecretPath(file: string): boolean {
  const basename = file.replace(/\\/g, "/").split("/").pop() ?? file;
  return SECRET_BASENAMES.some((pattern) => pattern.test(basename));
}

const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PRIVATE_KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
// "@@ -a[,b] +c[,d] @@"; git may append a heading (the enclosing function line).
const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
// Lines of a file's header block (after "diff --git", before its first "@@").
const FILE_HEADER_LINE =
  /^(?:index |--- |\+\+\+ |(?:new|deleted) file mode |old mode |new mode |(?:dis)?similarity index |rename (?:from|to) |copy (?:from|to) |Binary files )/;

interface RedactedDiff {
  text: string;
  /** Output offset of the end of the line behind each redaction, in order. */
  redactionEnds: number[];
}

/**
 * Redacts a single-file unified diff line by line (spec §4.3 rule 3).
 *
 * Lines are classified first. `---`/`+++` are headers only in a file's header
 * block (after `diff --git`, before its first `@@`); inside a hunk every line
 * is classified by its first character and counted against the `@@` header's
 * old and new line counts, so a removed `-- password=…` line is content.
 * Header-block lines, the `@@ … @@` part of hunk headers, `Binary files …
 * differ` and `\ No newline at end of file` are kept verbatim. The heading git
 * appends after `@@ … @@` is a line of the file, so it is redacted.
 *
 * Each PEM private-key block becomes the single line "[REDACTED:private_key]"
 * behind its BEGIN line's diff prefix before any other rule runs, counting one
 * redaction. A block runs through the next line containing "-----END …
 * PRIVATE KEY-----", or to the end of its hunk (the next `@@` or `diff --git`
 * line). Certificates and public keys are kept. Every other hunk line is
 * redacted after its one-character prefix. A line that is neither structure
 * nor a counted hunk line is redacted whole.
 *
 * Stops once the output passes `stopAfterBytes` UTF-8 bytes, because the cap
 * keeps no more; a 2 MiB lockfile diff costs about as much as a 32 KiB one.
 */
function redactDiffLines(diff: string, stopAfterBytes: number): RedactedDiff {
  const out: string[] = [];
  const redactionEnds: number[] = [];
  let outLength = 0;
  let outBytes = 0;
  // header: before the first "@@" of a file; hunk: inside a hunk body while
  // its line counts last; after: past a hunk body.
  let state: "header" | "hunk" | "after" = "header";
  let oldLeft = 0;
  let newLeft = 0;
  let pos = 0;

  const readLine = (): { line: string; eol: string } => {
    const newline = diff.indexOf("\n", pos);
    const end = newline === -1 ? diff.length : newline;
    const line = diff.slice(pos, end);
    pos = newline === -1 ? diff.length : newline + 1;
    return { line, eol: newline === -1 ? "" : "\n" };
  };
  const countHunkLine = (prefix: string): void => {
    if (state !== "hunk") return;
    if (prefix !== "+") oldLeft -= 1;
    if (prefix !== "-") newLeft -= 1;
    if (oldLeft <= 0 && newLeft <= 0) state = "after";
  };
  const push = (text: string, redactions: number): void => {
    out.push(text);
    outLength += text.length;
    outBytes += Buffer.byteLength(text, "utf8");
    for (let index = 0; index < redactions; index += 1) redactionEnds.push(outLength);
  };
  // Replaces the key block whose BEGIN is in `rest` (the line after `prefix`).
  const collapseKeyBlock = (prefix: string, rest: string, eol: string): void => {
    let blockEol = eol;
    const begin = PRIVATE_KEY_BEGIN.exec(rest);
    if (begin !== null && !PRIVATE_KEY_END.test(rest.slice(begin.index))) {
      while (
        pos < diff.length &&
        !diff.startsWith("@@", pos) &&
        !diff.startsWith("diff --git ", pos)
      ) {
        const inner = readLine();
        if (/^[+\- ]/.test(inner.line)) countHunkLine(inner.line.charAt(0));
        blockEol = inner.eol;
        if (PRIVATE_KEY_END.test(inner.line)) break;
      }
    }
    push(`${prefix}[REDACTED:private_key]${blockEol}`, 1);
  };

  while (pos < diff.length && outBytes <= stopAfterBytes) {
    const { line, eol } = readLine();
    const first = line.charAt(0);
    if (state === "hunk") {
      if (first === "\\") {
        push(line + eol, 0);
        continue;
      }
      if (first === "+" || first === "-" || first === " ") {
        countHunkLine(first);
        const content = line.slice(1);
        if (PRIVATE_KEY_BEGIN.test(content)) {
          collapseKeyBlock(first, content, eol);
          continue;
        }
        const redacted = redactText(content);
        push(first + redacted.text + eol, redacted.count);
        continue;
      }
      // The hunk's counts ran out early: classify the line as structure.
      state = "after";
    }
    if (line.startsWith("diff --git ")) {
      state = "header";
      push(line + eol, 0);
      continue;
    }
    const hunk = first === "@" ? HUNK_HEADER.exec(line) : null;
    if (hunk !== null) {
      oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
      newLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      state = oldLeft > 0 || newLeft > 0 ? "hunk" : "after";
      const heading = redactText(line.slice(hunk[0].length));
      push(hunk[0] + heading.text + eol, heading.count);
      continue;
    }
    if (first === "\\" || (state === "header" && FILE_HEADER_LINE.test(line))) {
      push(line + eol, 0);
      continue;
    }
    // Not unified-diff structure: redact the whole line.
    const begin = PRIVATE_KEY_BEGIN.exec(line);
    if (begin !== null) {
      const prefix = begin.index > 0 && /^[+\- ]/.test(line) ? first : "";
      collapseKeyBlock(prefix, line.slice(prefix.length), eol);
      continue;
    }
    const redacted = redactText(line);
    push(redacted.text + eol, redacted.count);
  }
  return { text: out.join(""), redactionEnds };
}

/**
 * Caps a single-file unified diff at `capBytes` UTF-8 bytes. Keeps every
 * complete hunk that fits and cuts before the "@@" header of the first hunk
 * that would overflow. When even the first hunk overflows, keeps the file
 * header and that hunk up to the last whole line within the cap. Walks only
 * the lines it keeps, so a 2 MiB lockfile diff costs no more than 32 KiB.
 */
export function capDiffText(
  diff: string,
  capBytes: number = DIFF_TEXT_CAP_BYTES,
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(diff, "utf8") <= capBytes) {
    return { text: diff, truncated: false };
  }
  let keptEnd = 0;
  let keptBytes = 0;
  let hunkStart = 0;
  let hunks = 0;
  while (keptEnd < diff.length) {
    const newline = diff.indexOf("\n", keptEnd);
    const lineEnd = newline === -1 ? diff.length : newline + 1;
    if (diff.startsWith("@@", keptEnd)) {
      hunkStart = keptEnd;
      hunks += 1;
    }
    const size = Buffer.byteLength(diff.slice(keptEnd, lineEnd), "utf8");
    if (keptBytes + size > capBytes) {
      return { text: diff.slice(0, hunks >= 2 ? hunkStart : keptEnd), truncated: true };
    }
    keptEnd = lineEnd;
    keptBytes += size;
  }
  return { text: diff, truncated: false };
}

/**
 * The desktop PrepareDiff (injected into the git collector): withholds secret
 * paths, then redacts line by line (private-key blocks first), then caps the
 * text (spec §4.3 rule 3). `hash` and `bytes` describe the raw diff;
 * `redactions` counts the replacements in the stored text, one per key block.
 */
export function prepareDiffForStorage(file: string, rawDiff: string): GitHunkDiff {
  const hash = diffHash(rawDiff);
  const bytes = diffBytes(rawDiff);
  if (isSecretPath(file)) {
    return { hash, bytes, truncated: false, redactions: 0, withheld: "secret_path" };
  }
  const redacted = redactDiffLines(rawDiff, DIFF_TEXT_CAP_BYTES);
  const capped = capDiffText(redacted.text);
  const kept = capped.text.length;
  return {
    hash,
    bytes,
    text: capped.text,
    truncated: capped.truncated,
    redactions: redacted.redactionEnds.filter((end) => end <= kept).length,
  };
}
