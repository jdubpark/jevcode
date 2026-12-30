import type { RedactionResult } from "./redactor.js";

// ---------------------------------------------------------------------------
// Named values: `password: x`, `"client_secret": "x"`, `dbPassword = "x"`,
// `DB_PASSWORD=x`, `--token x`. The key decides whether a value is a secret and
// the value's shape decides whether it is a literal or code, so source such as
// `password: string` and `token = getToken()` stays readable. When the two
// cannot be told apart, the value is redacted.
//
// A value is hidden whole, over all the lines its format gives it. Text is read
// line by line: a value that goes on after its line is an `OpenValue`, and the
// next line is first asked how much of it belongs to that value.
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
  /^(?:[^\s=]*[:-])?(?:[ \t]*L?\d+[ \t]*[→:|-]?)?[ \t+\-#/*>]*(?:(?:export|set|ENV|ARG|declare|typeset|local|readonly)[ \t]+(?:-\w+[ \t]+)*)?["'`]?(?:[\w-]+\.)*$/;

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

interface Span {
  start: number;
  end: number;
  text: string;
  /** Shared by the spans of one value, which counts once. */
  counts: { done: boolean };
}

/** A key that names a secret, and what stands around it. It judges its value on any line. */
interface SecretKey {
  key: string;
  kind: SecretKind;
  password: boolean;
  named: boolean;
  env: boolean;
  /** `:`, `=` and the like. Undefined for the space after a command-line flag. */
  sign: string | undefined;
  /** The text of the operator: a closing quote of the key, spaces and the sign. */
  operator: string;
  /** Where the key ends, for a value on its own line. */
  keyEnd: number | null;
  leads: boolean;
  flag: boolean;
  before: string;
  /** The quote that is still open before the key: `"TOKEN=x"`. The value ends where it closes. */
  within: string | null;
  declared: boolean;
  tight: boolean;
  /** How far the key's line is indented, and what its lines carry in front. */
  column: number;
  margin: Margin;
}

/** What stands before the text of a line: the number of a listing, a diff mark, a comment sign. */
interface Margin {
  gutter: boolean;
  indent: RegExp;
}

/** How a value that goes on after its line is told from what follows it. */
type Until =
  /** Lines indented more than the key: YAML block, folded and plain text. */
  | { type: "indent" }
  /** Everything up to the closing quote. */
  | { type: "mark"; mark: string }
  /** Lines, as long as each one ends in a backslash. */
  | { type: "backslash" }
  /** Lines up to the word that ends a here-document. */
  | { type: "word"; word: string }
  /** The value, or a list of values, starts on the next line. */
  | { type: "next"; list: boolean }
  /** The literals up to the closing bracket. */
  | { type: "bracket"; stack: string }
  /** Code that can go on with a literal: a fallback, an argument or another part of a string. */
  | { type: "code"; said: string; parts: boolean };

interface OpenValue {
  key: SecretKey;
  until: Until;
  counts: { done: boolean };
  /** The value around this one: a list goes on after a long item. */
  outer: OpenValue | null;
}

interface Judged {
  spans: Span[];
  open: OpenValue | null;
}

const ENCODED = /\\[n"]/;
const BLOCK_MARK = /^[|>][+-]?\d?$/;
const GUTTER = /^(?:[^\s=]*?[:-])?[ \t]*L?\d+(?:\t|[ ]*[→:|]|-)/;
// `<<EOF`, `<<~'EOF'`, `<< EOF` and PHP's `<<<EOF`. `a << b` is a shift, and `<<< "x"` is a value on the same line.
const HERE_DOCUMENT = /(?<!<)<<(?:<(?=["']?\w+["']?$)|[-~]?[ \t]*(?=\\?["'A-Z_])|[-~]?(?=[a-z]))\\?["']?([A-Za-z_]\w*)/;
const WHOLE_REDACTION = /^(?:(?:Bearer|Basic)[ \t]+)?\[REDACTED:\w+\]$/i;
// One part of a shell word: a plain character, an escape, quoted text or a substitution.
const SHELL_PART = /\\.|"(?:\\.|[^"\\])*"|'[^']*'|`[^`]*`|\$\([^)]*\)|[^\s"'`\\]/y;
const MAPPING = /^["'`]?[\w.$/-]+["'`]?[ \t]*:(?:[ \t]|$)/;
const JOINED_AFTER = /(?:\|\||\?\?|[+(,=\\?:]|\bor)$/;
const JOINED_BEFORE = /^(?:\|\||\?\?|or\b|[+.?:])/;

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

/**
 * The literal behind an environment lookup: `process.env.X || "literal"`, `getenv("X", "literal")`.
 * `after` skips what earlier lines said.
 */
function fallbackLiteral(rest: string, after = 0): { from: number; to: number } | null {
  for (const match of rest.matchAll(/(?:\|\||\?\?|\bor\b|,)[ \t]*(["'`])/g)) {
    const from = match.index + match[0].length;
    if (from <= after || match[1] === undefined) continue;
    const lookup = rest.slice(0, match.index);
    const comma = match[0].startsWith(",");
    if (comma && !/env|config|setting|\.get\(/i.test(lookup)) return null;
    const to = rest.indexOf(match[1], from);
    // `secret: process.env.X, "timeout": 30`: outside a call the comma ends the value, and the string names the next property.
    if (comma && openBrackets(lookup) <= 0 && to > 0 && /^[ \t]*:/.test(rest.slice(to + 1))) return null;
    const literal = rest.slice(from, to < 0 ? rest.length : to);
    if (literal.trim() === "" || literal.startsWith("[REDACTED:") || isReference(literal)) return null;
    return { from, to: from + literal.length };
  }
  return null;
}

const openBrackets = (text: string): number => text.split(/[([{]/).length - text.split(/[)\]}]/).length;

/** Whether a text goes on after its line: it ends in a backslash that is not escaped itself. */
function endsInBackslash(text: string): boolean {
  let from = text.length;
  while (text[from - 1] === "\\") from -= 1;
  return (text.length - from) % 2 === 1;
}

/** The quote that is open at `to`, when `open` was open at `from`. An apostrophe inside a word is not a quote. */
function openQuote(text: string, from: number, to: number, before: string | null): string | null {
  let open = before;
  for (let index = from; index < to; index += 1) {
    const character = text.charAt(index);
    if (character === "\\") index += 1;
    else if (character === open) open = null;
    else if (open === null && /["'`]/.test(character) && !(character === "'" && /\w/.test(text.charAt(index - 1)))) open = character;
  }
  return open;
}

/** The length of the shell word at the start of `text`. A word in quotes ends at `within`, spaces included. */
function shellWord(text: string, within: string | null, quoted: boolean): number {
  const close = within === null ? -1 : text.indexOf(within);
  if (quoted && close >= 0) return close;
  let end = 0;
  while (end < text.length && text[end] !== within) {
    SHELL_PART.lastIndex = end;
    if (!SHELL_PART.test(text)) break;
    end = SHELL_PART.lastIndex;
  }
  return end;
}

/** Where the text of a line starts, after its margin. */
function textStart(line: string, { gutter, indent }: Margin): { from: number; indent: number } {
  const skipped = gutter ? (GUTTER.exec(line)?.[0].length ?? 0) : 0;
  const width = indent.exec(line.slice(skipped))?.[0].length ?? 0;
  return { from: skipped + width, indent: width };
}

/** The index of the mark that closes a quoted text, or -1. */
function closingMark(line: string, mark: string, from: number): number {
  let to = line.indexOf(mark, from);
  // Outside an escaped string, `\"` does not close the value.
  while (mark.length === 1 && to > 0 && line[to - 1] === "\\" && line[to - 2] !== "\\") to = line.indexOf(mark, to + 1);
  return to;
}

/** Reads the key that ends at `keyEnd`, or null when it names no secret. `at` is where its value starts. */
function secretKey(line: string, keyStart: number, keyEnd: number, within: string | null): { key: SecretKey; at: number } | null {
  let start = keyStart;
  // `\nDB_PASSWORD=x` inside a JSON-encoded string: the escape is not part of the key.
  const escaped = line[start - 1] === "\\" && /[nrt]/.test(line[start] ?? "");
  if (escaped) start += 1;
  // `.env-3-DB_PASSWORD=x`: a search result's context line, not a dashed key.
  start += /^.*-\d+-(?=\w)/.exec(line.slice(start, keyEnd))?.[0].length ?? 0;
  const key = line.slice(start, keyEnd).replace(/^-+/, "");
  const password = PASSWORD_KEY.test(key) || PASS_KEY.test(key);
  const named = password || TOKEN_KEY.test(key);
  const env = ENV_KEY.test(key);
  if (!named && !env) return null;

  OPERATOR.lastIndex = keyEnd;
  const operator = OPERATOR.exec(line);
  if (operator === null) return null;
  const sign = operator[1]?.trim();
  const before = line.slice(Math.max(0, start - 400), start);
  const leads = escaped || (start <= 400 && LINE_LEAD.test(before));
  const flag = /(?:^|\s)$/.test(before) && line.startsWith("--", start);
  if (sign === undefined && !flag) return null;
  // The second branch of `found ? "secret" : "secrets"` is not a mapping.
  if (sign === ":" && /\?[ \t]*["'`]$/.test(before)) return null;

  // A diff mark or a list dash right before the key was read as part of it.
  const nameStart = start + (/^-+/.exec(line.slice(start, keyEnd))?.[0].length ?? 0);
  const number = GUTTER.exec(line.slice(0, Math.min(nameStart, 400)))?.[0].length;
  const gutter = number !== undefined;
  const front = line.slice(number ?? 0, nameStart);
  const marks = /^[ \t+\-#/*>]*/.exec(front)?.[0] ?? "";
  return {
    at: keyEnd + operator[0].length,
    key: {
      key, password, named, env, sign, operator: operator[0], keyEnd, leads, flag, before,
      within: within !== null && operator[0].includes(within) ? null : within,
      kind: password ? "password" : named ? "token" : "env_value",
      declared: sign !== undefined && /(?:^|[^=!])=$/.test(sign) && DECLARED.test(before),
      tight: operator[0] === "=",
      column: marks.length,
      margin: { gutter, indent: /[#/*>]/.test(marks) ? /^[ \t+\-#/*>]*/ : /^[+-]/.test(marks) ? /^[+-]?[ \t]*/ : /^[ \t]*/ },
    },
  };
}

/**
 * What to hide of the value that starts at `at`, and how it goes on after the line. Only the first characters of a
 * value decide what it is, so one very long line costs no more than many short ones.
 */
function judgeValue(
  key: SecretKey, line: string, at: number, counts: { done: boolean }, outer: OpenValue | null, steps?: { left: number },
): Judged {
  const { sign, leads, password, named, env, flag, tight } = key;
  const text = line.slice(at).trimEnd();
  const rest = text.slice(0, 1_000);
  const goesOn = (until: Until | null): OpenValue | null => (until === null ? outer : { key, until, counts, outer });
  const hide = (from: number, to: number, until: Until | null = null, closing = ""): Judged => {
    const open = goesOn(until);
    if (WHOLE_REDACTION.test(text.slice(from, to))) return { spans: [], open };
    return { spans: [{ start: at + from, end: at + to, text: `[REDACTED:${key.kind}]${closing}`, counts }], open };
  };
  const keep = (until: Until | null = null): Judged => ({ spans: [], open: goesOn(until) });
  const comparison = sign !== undefined && /^(?:==|!=)/.test(sign);

  if (sign === undefined && !(named && !FLAG_PROSE.test(rest))) return keep();
  if (rest === "") return keep(sign === undefined || comparison || sign === "=>" ? null : { type: "next", list: false });
  const redacted = /^(?:\\*["'`]{1,3})?(?:(?:Bearer|Basic)[ \t]+)?\[REDACTED:/i.test(rest);

  /** How a value goes on that ends its line without a closing quote. */
  const afterPlain = (): Until | null => {
    const document = HERE_DOCUMENT.exec(rest)?.[1];
    if (document !== undefined) return { type: "word", word: document };
    // `--token x \` puts the next argument on the next line. `x\` goes on.
    if (endsInBackslash(text) && ((leads && !flag) || /\S/.test(text.charAt(text.length - 2)))) return { type: "backslash" };
    return leads && sign !== undefined ? { type: "indent" } : null;
  };
  const context: NamedValue = {
    key: key.key, value: /^[^\s,;)}\]]*/.exec(rest)?.[0] ?? "", rest, password, declared: key.declared, tight,
  };
  /** Code shows its names; a literal behind a lookup is hidden, on this line or a later one. */
  const code = (): Judged => {
    const fallback = fallbackLiteral(rest);
    const until: Until = { type: "code", said: rest, parts: false };
    return fallback === null ? keep(until) : hide(fallback.from, fallback.to, until);
  };

  // An environment line keeps only its name: `export  X = 'a b' # c` becomes `export  X=[…]`.
  if (env && leads && sign === "=" && !PLAIN_ENV_KEY.test(key.key) && !redacted) {
    const literal = !/^["'`]/.test(rest);
    if (!password && /^\d{1,4}[;,]?$/.test(rest)) return keep();
    if (/^[{[(]$/.test(rest)) return keep(rest === "{" ? null : { type: "bracket", stack: rest });
    if (isReference(rest.replace(/^(["'`])(.*)\1$/, "$2"))) return keep();
    if (literal && readsAsCode({ ...context, password: true }) && !HERE_DOCUMENT.test(rest)) return code();
    const quoted = literal ? null : quotedValue(key, line, at);
    const until = quoted === null ? afterPlain() : quoted.until;
    const hidden = hide(0, text.length, until);
    const opening = until?.type === "mark" ? until.mark : "";
    if (key.keyEnd !== null) for (const span of hidden.spans) Object.assign(span, { start: key.keyEnd, text: `=${opening}[REDACTED:env_value]` });
    return hidden;
  }

  const quote = /^[bfru@$]{0,2}(\\*)["'`]/i.exec(rest);
  // A key such as STRIPE_KEY names a secret in an environment, and a storage key in code.
  if (!named) {
    const quotedKey = /["'`]/.test(key.operator);
    const yaml = leads && sign === ":" && !text.endsWith(",");
    if (!(tight || (quotedKey && (quote !== null || rest.startsWith("["))) || yaml)) return keep();
    if (/^["'`]?\d{1,6}["'`]?,?$/.test(rest)) return keep();
  }
  if (comparison && (quote === null || !password)) return keep();
  if (sign === "=>" && (quote === null || !/["'`]/.test(key.operator))) return keep();

  if (quote !== null) {
    // `"Found token:", token`: this quote closes the string that holds the key.
    if (/^["'`][ \t]*(?:[,;)\]}](?=$|[\s,;)\]}])|\+[ \t])/.test(rest)) return keep();
    const { from, to, until, closing } = quotedValue(key, line, at);
    const literal = text.slice(from, to);
    if (literal.trim() === "" || isReference(literal) || TYPE_WORD.exec(literal)?.[0] === literal) return keep(until);
    return hide(from, to, until, closing);
  }

  // In an encoded string only the first part is this value: `encodedValues` reads the rest.
  if (redacted) return ENCODED.test(rest) ? keep() : hide(0, plainEnd(key, rest, text), afterPlain());
  // A YAML block marker: the text follows on lines of its own. In text whose lines were joined it follows at once.
  if (BLOCK_MARK.test(rest)) return keep(leads && sign === ":" ? { type: "indent" } : null);
  const joined = /^[|>][+\d-]{0,2}[ \t]+/.exec(rest)?.[0].length ?? 0;
  if (sign === ":" && joined > 0 && TYPE_WORD.test(rest.slice(joined))) return keep();
  if (sign === ":" && joined > 0 && named) return hide(0, text.length, afterPlain());

  const list = /^[[(]/.test(rest) ? bracketItems(key, line, at, "", counts, outer, steps) : null;
  // An opening bracket, a JSX expression or nothing at all.
  if (/^(?:[,;)\]}]|[{[(](?:$|[\s"'`{[(.)\]}]|[A-Za-z_$.]+[\s:)}\](,]))/.test(rest)) return list ?? keep();
  const document = HERE_DOCUMENT.test(rest);
  if (REFERENCE.test(rest) && !document) return keep();
  const length = plainEnd(key, rest, text);
  if (length === 0) return keep();
  if (!(flag || /[?&]$/.test(key.before)) && !document && readsAsCode(context)) return code();
  const plain = hide(0, length, afterPlain());
  return list === null ? plain : { spans: [...plain.spans, ...list.spans], open: list.open ?? plain.open };
}

/** The length of a value without quotes. */
function plainEnd({ sign, leads, password, flag, tight, before, within }: SecretKey, rest: string, text: string): number {
  // A value on its own line may hold spaces and punctuation, so it runs to the end.
  if (leads && sign !== undefined && password) return text.length;
  // The rest of a word whose first part is hidden already.
  const hidden = /^(?:(?:Bearer|Basic)[ \t]+)?\[REDACTED:\w+\][^\s"'`,;&)}\]\\]*/i.exec(rest)?.[0];
  if (hidden !== undefined && !(leads && sign !== undefined && within === null)) return hidden.length;
  // A mapping or argument ends at its punctuation; a shell word or URL ends at a space.
  const property = sign !== undefined && sign.endsWith(":") && !leads;
  const inFlow = property && /[{[][^}\]]*$/.test(before);
  const word = leads && sign !== undefined && within === null ? text
    : inFlow ? (/^(?:\[REDACTED:\w+\]|[^,;)}\]])+/.exec(rest)?.[0].trimEnd() ?? "")
      : (property ? /^(?:(?:Bearer|Basic)[ \t]+)?(?:\[REDACTED:\w+\]|[^\s,;)}\]])+/i : /^(?:(?:Bearer|Basic)[ \t]+)?\S+/i).exec(rest)?.[0] ?? "";
  const shell = flag || tight || leads ? rest.slice(0, shellWord(rest, within, /["'`]$/.test(before))) : "";
  const ends = (part: string) => part.replace(/(\[REDACTED:\w+\])?[\\"'`,;)}\]]*$/, "$1").length;
  return Math.max(ends(word), ends(shell));
}

/**
 * The text inside the quotes that start at `at`, with the parts joined to it, as offsets from `at`. `closing` is the
 * mark that the hidden text needs when the last part ended in another way.
 */
function quotedValue(key: SecretKey, line: string, at: number): { from: number; to: number; end: number; until: Until | null; closing: string } {
  const opening = /^[bfru@$]{0,2}(\\*)("""|'''|```|["'`])/i.exec(line.slice(at, at + 40)) ?? ["", "", ""];
  const length = line.trimEnd().length - at;
  const from = opening[0].length;
  let mark = `${opening[1] ?? ""}${opening[2] ?? ""}`;
  // `""`, not the start of `"""`.
  if (mark.length === 3 && !mark.startsWith("\\") && line.indexOf(mark, at + from) < 0 && /^["'`]*[,;)\]}]/.test(line.slice(at + from))) mark = mark.slice(0, 1);
  // Only text that can hold line breaks stays open: a template, a long string, and a value that has its line for itself.
  const goesOn = (last: string): Until | null =>
    !last.startsWith("\\") && key.within === null && (key.leads || last.length === 3 || last === "`") ? { type: "mark", mark: last } : null;
  const start = mark.length === 1 && opening[2]?.length === 3 ? from - 2 : from;
  const close = closingMark(line, mark, at + start);
  if (close < 0) return { from: start, to: length, end: length, until: goesOn(mark), closing: "" };
  const after = joinedParts(key, line, close, mark);
  return { from: start, to: after.to - at, end: after.end - at, until: after.unclosed === null ? after.until : goesOn(after.unclosed), closing: after.closing };
}

interface JoinedParts {
  to: number;
  end: number;
  /** The mark of a last part that is still open. */
  unclosed: string | null;
  until: Until | null;
  closing: string;
}

/** Follows a closed string over the parts joined to it: `'a''b'`, `"a"b`, `"a" "b"`, `"a" + "b"`. */
function joinedParts(key: SecretKey, line: string, close: number, mark: string): JoinedParts {
  let to = close;
  let end = close + mark.length;
  let last = mark;
  while (!mark.startsWith("\\") && mark !== key.within) {
    const word = key.tight ? /^(?:\\.|\/(?!>)|[^\s"'`\\/,;&|<>()[\]{}])+/.exec(line.slice(end))?.[0].length ?? 0 : 0;
    if (word > 0) {
      end += word;
      to = end;
      last = "";
      continue;
    }
    const joint = /^(?:[ \t]*[+.])?[ \t]*[bfru]{0,2}("""|'''|["'`])/i.exec(line.slice(end));
    if (joint?.[1] === undefined || joint[1] === key.within) break;
    const from = end + joint[0].length;
    const next = closingMark(line, joint[1], from);
    if (next < 0) return { to: line.trimEnd().length, end: line.length, unclosed: joint[1], until: null, closing: joint[1] === mark ? "" : mark + joint[1] };
    // `"a" "b": 1` is the next property.
    if (/^[ \t]*:/.test(line.slice(next + joint[1].length))) break;
    to = next;
    last = joint[1];
    end = next + last.length;
  }
  // `"a"b` and `"a"'b'` do not end in the mark that opened the value.
  if (last !== mark) to = end;
  const said = line.slice(end).trim();
  const more = said === "" || JOINED_BEFORE.test(said);
  return { to, end, unclosed: null, until: more ? { type: "code", said, parts: true } : null, closing: last === mark ? "" : mark };
}

/** The literals between brackets. Inside braces each key judges its own value. A backslash is encoded text: see `encodedValues`. */
function bracketItems(
  key: SecretKey, line: string, at: number, opened: string, counts: { done: boolean }, outer: OpenValue | null, steps = { left: Infinity },
): Judged & { end: number } {
  const spans: Span[] = [];
  const open = (stack: string): OpenValue => ({ key, until: { type: "bracket", stack }, counts, outer });
  const bare: NamedValue = { key: key.key, value: "", rest: "", password: false, declared: false, tight: false };
  let stack = opened;
  let index = at;
  while (index < line.length) {
    steps.left -= 1;
    // Lists inside lists on one endless line: the rest of it is hidden without another look.
    if (steps.left < 0) {
      spans.push({ start: index, end: line.length, text: `[REDACTED:${key.kind}]`, counts });
      return { spans, open: open(stack), end: line.length };
    }
    const part = line.slice(index);
    const redacted = /^\[REDACTED:\w+\]/.exec(part)?.[0].length;
    const quote = /^[bfru]{0,2}("""|'''|["'`])/i.exec(part);
    const literal = !stack.endsWith("{");
    if (redacted !== undefined) index += redacted;
    else if (/^[[({]/.test(part)) {
      stack += part[0];
      index += 1;
    } else if (/^[\])}]/.test(part)) {
      stack = stack.slice(0, -1);
      index += 1;
      if (stack === "") return { spans, open: outer, end: index };
    } else if (quote?.[1] !== undefined) {
      const from = index + quote[0].length;
      const close = closingMark(line, quote[1], from);
      const to = close < 0 ? line.trimEnd().length : close;
      const content = line.slice(from, to);
      const names = /^[ \t]*:/.test(line.slice(to + quote[1].length)) || TYPE_WORD.exec(content)?.[0] === content;
      if (literal && !names && content.trim() !== "" && !isReference(content)) {
        spans.push({ start: from, end: to, text: `[REDACTED:${key.kind}]`, counts });
      }
      if (close < 0) {
        const long = quote[1].length === 3 || quote[1] === "`" || (key.tight && key.leads);
        return { spans, end: line.length, open: long && literal ? { key, until: { type: "mark", mark: quote[1] }, counts, outer: open(stack) } : open(stack) };
      }
      index = to + quote[1].length;
    } else if (part.startsWith("\\")) return { spans, open: outer, end: index };
    else if (/^(?:#|\/\/)/.test(part)) break;
    else {
      const word = /^[^\s,()[\]{}"'`]+/.exec(part)?.[0] ?? part[0] ?? "";
      const after = line.slice(index + word.length);
      const shell = key.tight && key.leads;
      const hidden = literal && /[\w]/.test(word) && !/^\d{1,4}$/.test(word) && !word.endsWith(":") && !isReference(word) && !/^[ \t]*\(/.test(after) && !DOTTED.test(word)
        && (shell || !readsAsCode({ ...bare, value: word, rest: `${word},` }));
      if (hidden && stack !== "") spans.push({ start: index, end: index + word.length, text: `[REDACTED:${key.kind}]`, counts });
      index += word.length;
    }
  }
  return { spans, open: stack === "" ? outer : open(stack), end: line.length };
}

/** How much of `line` belongs to an open value. Null when the value ended before it. `end` is where other text starts. */
function continueValue(open: OpenValue, line: string): (Judged & { end: number }) | null {
  const { key, until, counts, outer } = open;
  const { from, indent } = textStart(line, key.margin);
  const length = line.trimEnd().length;
  const blank = from >= length;
  const all = (next: OpenValue | null): Judged & { end: number } => ({
    spans: blank ? [] : [{ start: from, end: length, text: `[REDACTED:${key.kind}]`, counts }],
    open: next,
    end: line.length,
  });
  switch (until.type) {
    case "indent":
      return blank || indent > key.column ? all(open) : null;
    case "backslash":
      if (key.flag || !key.leads) {
        // Only the rest of the word belongs to an argument.
        const word = /[ \t]/.test(line.slice(from - indent, from)) ? 0 : shellWord(line.slice(from, length), null, false);
        if (word === 0) return null;
        if (from + word < length) return { spans: [{ start: from, end: from + word, text: `[REDACTED:${key.kind}]`, counts }], open: outer, end: from + word };
      }
      return all(endsInBackslash(line.trimEnd()) ? open : outer);
    case "word":
      return new RegExp(String.raw`^${until.word}\b[\s;,)"'\x60]*$`).test(line.slice(from)) ? { spans: [], open: outer, end: line.length } : all(open);
    case "mark": {
      const close = closingMark(line, until.mark, 0);
      if (close < 0) return all(open);
      const after = joinedParts(key, line, close, until.mark);
      const to = after.to;
      const next = after.unclosed !== null ? { ...open, until: { type: "mark" as const, mark: after.unclosed } } : after.until === null ? outer : { ...open, until: after.until };
      const start = Math.min(from, to);
      const hidden = line.slice(start, to).trim();
      return { spans: hidden === "" ? [] : [{ start, end: to, text: `[REDACTED:${key.kind}]${after.closing}`, counts }], open: next, end: after.end };
    }
    case "bracket":
      return bracketItems(key, line, from, until.stack, counts, outer);
    case "next": {
      if (blank) return { spans: [], open, end: line.length };
      const item = /^-[ \t]+/.exec(line.slice(from))?.[0].length ?? 0;
      const value = from + item;
      if (item > 0 ? indent < key.column : until.list || !(indent > key.column || /^["'`]/.test(line.slice(from)))) return null;
      if (item === 0 && /^[}\])]/.test(line.slice(from))) return null;
      if (MAPPING.test(line.slice(value))) return item > 0 ? { spans: [], open, end: value } : null;
      const list: OpenValue | null = item > 0 ? { ...open, until: { type: "next", list: true } } : outer;
      return { ...judgeValue({ ...key, keyEnd: null }, line, value, item > 0 ? { done: false } : counts, list), end: line.length };
    }
    case "code": {
      const text = line.slice(from, length);
      const before = until.said.length;
      // `"a"` on one line and `"b"` on the next are one string in C and Python.
      const adjacent = until.parts && until.said === "" && indent > key.column && /^[bfru]{0,2}(["'`]).*\1[ \t]*(?![ \t]*[:=])/i.test(text);
      if (blank || before > 1_000 || !(adjacent || JOINED_BEFORE.test(text) || JOINED_AFTER.test(until.said) || openBrackets(until.said) > 0)) return null;
      const said = `${until.said} ${text}`;
      const next: OpenValue = { ...open, until: { ...until, said } };
      const literal = fallbackLiteral(said, before);
      const part = until.parts ? /^(?:\|\||\?\?|or\b|[+.])?[ \t]*(?=[bfru]{0,2}["'`])/i.exec(text)?.[0].length : undefined;
      if (part === undefined && literal === null) return { spans: [], open: next, end: from };
      const at = from + (part ?? (literal?.from ?? 0) - before - 2);
      const quoted = quotedValue(key, line, at);
      const content = line.slice(at + quoted.from, at + quoted.to);
      const spans = content.trim() === "" || isReference(content) ? []
        : [{ start: at + quoted.from, end: at + quoted.to, text: `[REDACTED:${key.kind}]${quoted.closing}`, counts }];
      const goesOn = quoted.until?.type === "mark" ? quoted.until : { ...until, said };
      return { spans, open: { ...open, until: goesOn }, end: at + quoted.end };
    }
  }
}

function scanLine(line: string, before: OpenValue | null): Judged {
  const spans: Span[] = [];
  let open = before;
  let end = 0;
  while (open !== null) {
    const found = continueValue(open, line);
    if (found === null) {
      open = open.outer;
      continue;
    }
    for (const span of found.spans) spans.push(span);
    open = found.open;
    end = found.end;
    break;
  }
  let quote: string | null = null;
  let read = 0;
  const steps = { left: 4 * line.length + 1_000 };
  NAMED.lastIndex = 0;
  for (let match = NAMED.exec(line); match !== null; match = NAMED.exec(line)) {
    quote = openQuote(line, read, match.index, quote);
    read = match.index;
    const found = secretKey(line, match.index, match.index + match[0].length, quote);
    if (found === null) continue;
    const judged = judgeValue(found.key, line, found.at, { done: false }, null, steps);
    for (const span of judged.spans) spans.push(span);
    if (judged.open !== null && match.index >= end) open = judged.open;
    const last = judged.spans.at(-1);
    if (last !== undefined && judged.open?.until.type !== "bracket") NAMED.lastIndex = Math.max(NAMED.lastIndex, last.end);
  }
  return { spans: line.includes("\\") ? [...spans, ...encodedValues(line)] : spans, open };
}

/** The values inside encoded strings, which are read as the text they hold: `"config": "password: |\\n  x"`. */
function encodedValues(line: string): Span[] {
  const spans: Span[] = [];
  for (const { 0: string, index } of line.matchAll(/(?:\\.|[^"\\])+/g)) {
    if (!ENCODED.test(string)) continue;
    let text = "";
    const at: number[] = [];
    for (const { 0: unit, index: offset } of string.matchAll(/\\?[^]/g)) {
      const character = unit.charAt(unit.length - 1);
      text += unit.length === 1 ? character : ({ n: "\n", r: "\r", t: "\t" }[character] ?? character);
      at.push(index + offset);
    }
    at.push(index + string.length);
    let open: OpenValue | null = null;
    let from = 0;
    for (const part of text.split("\n")) {
      const found = scanLine(part, open);
      open = found.open;
      for (const span of found.spans) {
        spans.push({ ...span, start: at[from + span.start] ?? 0, end: at[from + span.end] ?? 0, text: span.text.replace(/["\\]/g, "\\$&") });
      }
      from += part.length + 1;
    }
  }
  return spans;
}

function applySpans(line: string, spans: Span[]): RedactionResult {
  if (spans.length === 0) return { text: line, count: 0 };
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  let text = "";
  let copied = 0;
  let count = 0;
  for (const span of spans) {
    if (WHOLE_REDACTION.test(line.slice(span.start, span.end))) continue;
    // Spans that overlap are one value.
    const overlaps = text !== "" && span.start <= copied;
    if (!overlaps) {
      text += line.slice(copied, span.start) + span.text;
      if (!span.counts.done) count += 1;
    }
    span.counts.done = true;
    copied = Math.max(copied, span.end);
  }
  return { text: text + line.slice(copied), count };
}

/**
 * Hides named values line by line. A diff holds two texts, the old and the new file, that share their context lines,
 * so a value that is open in one of them says nothing about a line that belongs to the other one.
 */
export class NamedValueRedactor {
  private readonly open: { old: OpenValue | null; new: OpenValue | null } = { old: null, new: null };

  /** The next line is not the one after the last line. */
  reset(): void {
    this.open.old = null;
    this.open.new = null;
  }

  redact(line: string, side: "+" | "-" | " " = " "): RedactionResult {
    const { open } = this;
    if (side !== " " || open.old === open.new) {
      const { spans, open: next } = scanLine(line, side === "-" ? open.old : open.new);
      if (side !== "+") open.old = next;
      if (side !== "-") open.new = next;
      return applySpans(line, spans);
    }
    const [old, fresh] = [scanLine(line, open.old), scanLine(line, open.new)];
    open.old = old.open;
    open.new = fresh.open;
    return applySpans(line, [...old.spans, ...fresh.spans]);
  }
}
