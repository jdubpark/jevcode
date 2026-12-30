import { endsInBackslash, PROPERTIES_FILE, readPropertyLine, type OpenProperty } from "./properties.js";
import type { RedactionResult } from "./redactor.js";

// ---------------------------------------------------------------------------
// Named values: `password: x`, `"client_secret": "x"`, `dbPassword = "x"`,
// `DB_PASSWORD=x`, `--token x`. The key decides whether a value is a secret.
//
// What stays visible is listed here, and everything else is hidden. In a
// configuration file that is an empty value, true, false, null and a reference
// such as `${NAME}`. Anywhere else it is also code: a value that is made of
// names, types, calls and operators from its first character to its last. The
// text in quotes inside such code is hidden on its own.
//
// A value is hidden whole, over all the lines its format gives it. Text is read
// line by line: a value that goes on after its line is an `OpenValue`, and the
// next line is first asked how much of it belongs to that value. A .properties
// file has rules of its own for that (`scanProperty`).
// ---------------------------------------------------------------------------

/** Files in which an unquoted value is a literal, never code. */
const CONFIG_FILE = /(?:^|[\\/])(?:\.env[^\\/]*|[^\\/]*\.(?:ya?ml|json|jsonc|json5|jsonl|toml|env|properties|ini|cfg|conf|tfvars)(?:\.(?:example|sample|template|tmpl|dist|local|j2|bak))*)$/i;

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
  /\\*["'`]?\]?(?:[ \t]*(\??(?::|[ \t])[ \t]*(?:&?(?:string|str|String)|Optional\[str\]|[A-Z]\w*)(?:[ \t]*\|[ \t]*(?:null|undefined|None))?[ \t]+=(?=[ \t])|:=|=>|={1,3}|!==?|\??:(?!:))[ \t]*|[ \t]+)/y;
// What may precede a key that starts its line: a file name and line number from
// a numbered read or a search, a diff or list marker, `export` and a quote.
const LINE_LEAD =
  /^(?:[^\s=]*[:-])?(?:[ \t]*L?\d+[ \t]*[→:|-]?)?[ \t+\-#/*>]*(?:(?:export|set|ENV|ARG|declare|typeset|local|readonly)[ \t]+(?:-\w+[ \t]+)*)?["'`]?(?:[\w-]+\.)*$/;

const TYPE_WORD =
  /^(?:string|str|String|number|boolean|bool|int|float|bytes|bigint|symbol|object|any|unknown|never|void|null|undefined|nil|None|true|false|True|False)$/;
// `${NAME}`, `$NAME`, `${{ secrets.NAME }}` and `{{ name }}`. A `${NAME:-default}` carries a literal, so it is not a reference.
const REFERENCES = /\$\{\{?[\w.()[\]?! ]*\}?\}|\{\{[^{}"']*\}\}|\$[A-Z]+\d?(?:_[A-Z]+\d?)*(?!\w)/g;
const REFERENCE = new RegExp(String.raw`^(?:(?:[Bb]earer|[Bb]asic|[Tt]oken)[ \t]+)?(?:${REFERENCES.source}|\$\([A-Z_]+\))$`);
// Outside a configuration file also `$(command)` and `<your-token>`, made of words.
const PLACEHOLDER = /^(?:\$\((?!echo|printf)[a-z][\w./~ \t:$-]*\)|<[a-z][a-z _-]*>)$/;

// A name made of words. The case of a random token changes far more often, and it holds digits.
const NAME = String.raw`[_$#]*(?:[A-Z][A-Z_]*|(?:[A-Z]{2,4}(?=[A-Z][a-z]{2}))?(?:[a-z]{2,16}|[A-Z][a-z]{2,15})(?:[A-Z][a-z]{2,15}|(?:UU?ID|ID|UR[IL]|API|HTTP|JWT|JSON|UI|DB|IO|IP|To|Or|By|Of|In|On|At|Is|As|Id|No|Up)(?![a-z])|_[a-z]{1,16}|_\d(?!\d))*|[A-Za-z]\d?)(?!\w)`;
const MEMBER = String.raw`(?:\?\.|!?\.|::|->)#?${NAME}`;
// In the text that the grammar reads, these stand for a literal and for brackets with valid content.
const LITERAL = "\u0001";
const GROUP = "\u0002";
const PREFIX = String.raw`(?:(?:await|new|typeof|keyof|not|return|async|function|void|yield|throw|const|let|var|lambda|readonly)[ \t]+|\.\.\.|[!*&~-])*`;
const OPERAND = new RegExp(String.raw`^${PREFIX}(?:\d{1,4}|(?:${NAME}|${LITERAL}+|${GROUP})(?:(?:\?\.)?${GROUP}|[!?]|${MEMBER})*)$`);
// Operators between operands. Formatted code has spaces around them, and a password seldom does.
const BINARY = String.raw`[ \t](?:\|\||\?\?|&&|===?|!==?|=>|->|[<>+*/-]=|[|&+*/%<>=?:-]|or|and|if|else|in|is|as)(?=[ \t])`;
const TOP_LEVEL = new RegExp(BINARY);
const INSIDE = new RegExp(String.raw`${BINARY}|(?<=[\w)\]${LITERAL}${GROUP}])[+*/%-](?!>)|[,;]|:(?!:)|=(?![=>])|=>`);
const AFTER = new RegExp(String.raw`${BINARY}|:(?!:)|=(?![=>])|=>`);
const BRACKETS = new RegExp(String.raw`\(([^()[\]{}]*)\)|\[([^()[\]{}]*)\]|\{([^()[\]{}]*)\}|(?<=\w)<([^()[\]{}<>]*)>`, "g");
/** What reads a value by its name: `environ["X"]`, `getenv("X"`, `config.get("X"`. */
const LOOKUP = /(?:[\w)\]]\[|(?:get|env|item|input|header|cookie|param|secret|config)\()[ \t]*$/i;
const CALLED_WITH = /\w\([ \t]*$/;
const ARGUMENT_NAME = /^(?:[A-Z]{2,}(?:_[A-Z]{2,})+|hex|base64(?:url)?|utf-?8|sha\d+)$/;
const LOOKUP_NAME = new RegExp(String.raw`^${NAME}(?:[-.:/]${NAME})*$`);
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
  /** The line is from a configuration file, and the key is not in a string of it. */
  config: boolean;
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
  /** Lines indented more than the key: YAML block and folded text. */
  | { type: "indent" }
  /** Lines, as long as each one ends in a backslash. */
  | { type: "backslash" }
  /** Lines up to the word that ends a here-document. */
  | { type: "word"; word: string }
  /** The value, or a list of values, starts on the next line. */
  | { type: "next"; list: boolean }
  | ({ type: "value" } & Unfinished);

/** A value that a bracket, a quote or an operator can carry to the next line. */
interface Unfinished {
  /** The brackets that are still open. */
  stack: string;
  /** The quote that is still open. */
  mark: string | null;
  /** The value starts with a bracket: a list, not the arguments of a call. */
  list: boolean;
  /** The line ended in an operator. */
  more: boolean;
  /** Text that is not code was found in the value. */
  hidden: boolean;
  /** Lines indented more than the key belong to the value: YAML plain text. */
  plain: boolean;
}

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
// With a tag or an anchor in front: `!vault |`.
const BLOCK_MARK = /^(?:(?:!!?|&)[a-z]+[ \t]+)*[|>][+-]?\d?$/;
const GUTTER = /^(?:[^\s=]*?[:-])?[ \t]*L?\d+(?:\t|[ ]*[→:|]|-)/;
// `<<EOF`, `<<~'EOF'`, `<< EOF` and PHP's `<<<EOF`. `a << b` is a shift, and `<<< "x"` is a value on the same line.
const HERE_DOCUMENT = /(?<!<)<<(?:<(?=["']?\w+["']?$)|[-~]?[ \t]*(?=\\?["'A-Z_])|[-~]?(?=[a-z]))\\?["']?([A-Za-z_]\w*)/;
const WHOLE_REDACTION = /^(?:(?:Bearer|Basic)[ \t]+)?\[REDACTED:\w+\]$/i;
const MAPPING = /^["'`]?[\w.$/-]+["'`]?[ \t]*:(?:[ \t]|$)/;
/** An object or a mapping: each key in it judges its own value. */
const OBJECT = /^\{[ \t]*(?:$|\}(?![^\s,;)\]}])|["'`]?[\w.$-]+["'`]?[ \t]*(?::(?=$|[\s"'`{[])|=[ \t])|\.\.\.[a-z])/;
const JOINED_AFTER = /(?:\|\||\?\?|&&|[+(,=\\?:|&]|\b(?:or|and))$/;
const JOINED_BEFORE = /^(?:\|\|?|&&?|\?\?|(?:or|and)\b|\+(?=[ \t"'`])|[.?:])/;
const TERMINATOR = /^[ \t]*[,;)\]}]/;
/** `KEY = "a", "b"`: a list without brackets. */
const MORE_VALUES = /^[ \t]*,[ \t]*[bfru]{0,2}(["'`])(?:\\.|(?!\1).)*\1[ \t]*(?:[,;)\]}]|$)/i;
const COMMENT = /[ \t](?:#(?=[ \t!]|$)|\/\/|\/\*)/y;
const QUOTE = /(\\*)("""|'''|```|["'`])/y;
const TYPE_ARGUMENTS = /(?<=\w)<[\w\s,.|&[\]<>{}:?]{0,200}>/y;
const REDACTION = /\[REDACTED:\w+\]/y;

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

/** Where the text of a line starts, after its margin. */
function textStart(line: string, { gutter, indent }: Margin): { from: number; indent: number } {
  const skipped = gutter ? (GUTTER.exec(line)?.[0].length ?? 0) : 0;
  const width = indent.exec(line.slice(skipped))?.[0].length ?? 0;
  return { from: skipped + width, indent: width };
}

/** What secret a key names, or null when it names none. */
function secretOf(key: string): Pick<SecretKey, "password" | "named" | "env" | "kind"> | null {
  const password = PASSWORD_KEY.test(key) || PASS_KEY.test(key);
  const named = password || TOKEN_KEY.test(key);
  const env = ENV_KEY.test(key);
  return named || env ? { password, named, env, kind: password ? "password" : named ? "token" : "env_value" } : null;
}

/** Reads the key that ends at `keyEnd`, or null when it names no secret. `at` is where its value starts. */
function secretKey(line: string, keyStart: number, keyEnd: number, within: string | null, config: boolean): { key: SecretKey; at: number } | null {
  let start = keyStart;
  // `\nDB_PASSWORD=x` inside a JSON-encoded string: the escape is not part of the key.
  const escaped = line[start - 1] === "\\" && /[nrt]/.test(line[start] ?? "");
  if (escaped) start += 1;
  // `.env-3-DB_PASSWORD=x`: a search result's context line, not a dashed key.
  start += /^.*-\d+-(?=\w)/.exec(line.slice(start, keyEnd))?.[0].length ?? 0;
  const key = line.slice(start, keyEnd).replace(/^-+/, "");
  const secret = secretOf(key);
  if (secret === null) return null;
  const { env } = secret;

  const before = line.slice(Math.max(0, start - 400), start);
  // `docker run -v $PWD:/app`: the folder, not a password.
  if (key === "PWD" && before.endsWith("$")) return null;
  const leads = escaped || (start <= 400 && LINE_LEAD.test(before));
  const flag = /(?:^|\s)$/.test(before) && line.startsWith("--", start);
  OPERATOR.lastIndex = keyEnd;
  // `KEY==x` and `--token=>x` compare nothing: the value starts with the second sign.
  const operator = /^=[=>]/.test(line.slice(keyEnd, keyEnd + 2)) && (flag || (leads && (env || config))) ? ["=", "="] : OPERATOR.exec(line);
  if (operator?.[0] === undefined) return null;
  const sign = operator[1]?.trim();
  if (sign === undefined && !flag) return null;
  // The second branch of `found ? "secret" : "secrets"` is not a mapping.
  if (sign === ":" && /\?[ \t]*["'`]$/.test(before)) return null;

  // A diff mark or a list dash right before the key was read as part of it.
  const nameStart = start + (/^-+/.exec(line.slice(start, keyEnd))?.[0].length ?? 0);
  const number = GUTTER.exec(line.slice(0, Math.min(nameStart, 400)))?.[0].length;
  const gutter = number !== undefined;
  const front = line.slice(number ?? 0, nameStart);
  const at = keyEnd + operator[0].length;
  const open = within !== null && operator[0].includes(within) ? null : within;
  // `"Found token:", token`: this quote closes the string that holds the key.
  if (open !== null && line[at] === open && /^.[ \t]*(?:$|[,;)\]}](?=$|[\s,;)\]}])|\+[ \t])/.test(line.slice(at))) return null;
  const marks = /^[ \t+\-#/*>]*/.exec(front)?.[0] ?? "";
  return {
    at,
    key: {
      ...secret, key, sign, operator: operator[0], keyEnd, leads, flag, before,
      config: config && open === null, within: open,
      declared: sign === ":=" || DECLARED.test(before),
      tight: operator[0] === "=",
      column: marks.length,
      margin: { gutter, indent: /[#/*>]/.test(marks) ? /^[ \t+\-#/*>]*/ : /^[+-]/.test(marks) ? /^[+-]?[ \t]*/ : /^[ \t]*/ },
    },
  };
}

/** The index of the mark that closes a quoted text, or -1. */
function closingMark(line: string, mark: string, from: number): number {
  let to = line.indexOf(mark, from);
  // Outside an escaped string, `\"` does not close the value.
  while (mark.length === 1 && to > 0 && line[to - 1] === "\\" && line[to - 2] !== "\\") to = line.indexOf(mark, to + 1);
  return to;
}

/** The part of a line that belongs to a value. */
interface Region {
  /** Where the value starts, or goes on after the braces that were open before this line. */
  from: number;
  to: number;
  /** The brackets that are open at `from`, and at the end. */
  before: string;
  stack: string;
  mark: string | null;
  /** The texts in quotes: `start` and `stop` are outside the quotes, `from` and `to` inside. */
  literals: { start: number; from: number; to: number; stop: number }[];
}

const CLOSING: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const OPENING: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
const lengthAt = (pattern: RegExp, line: string, index: number): number => {
  pattern.lastIndex = index;
  return pattern.exec(line)?.[0].length ?? 0;
};

/**
 * Follows a value to its end: over what its brackets and quotes hold, up to the punctuation or the comment after it.
 * With `word` it is one word of a command or an address, which ends at a space.
 */
function readRegion(line: string, at: number, open: { stack: string; mark: string | null }, { config, within }: SecretKey, word: boolean): Region {
  const length = line.trimEnd().length;
  const region: Region = { from: at, to: at, before: open.stack, stack: open.stack, mark: open.mark, literals: [] };
  let inBraces = !config && open.stack.includes("}");
  let index = at;
  const quoted = (start: number, from: number, mark: string): void => {
    const close = closingMark(line, mark, from);
    region.mark = close < 0 ? mark : null;
    index = close < 0 ? length : close + mark.length;
    region.literals.push({ start, from, to: close < 0 ? length : close, stop: index });
    region.to = index;
  };
  if (open.mark !== null) quoted(at, at, open.mark);
  while (index < length) {
    const character = line.charAt(index);
    const { stack } = region;
    if (character === within && index > at) break;
    if (/\s/.test(character)) {
      if (word && stack === "") break;
      if (!(config && stack === "") && lengthAt(COMMENT, line, index) > 0) break;
      index += 1;
      continue;
    }
    const redacted = lengthAt(REDACTION, line, index);
    const types = lengthAt(TYPE_ARGUMENTS, line, index);
    const quote = lengthAt(QUOTE, line, index);
    const letters = /(?:^|[^\w])([bfru@$]{1,2})$/i.exec(line.slice(Math.max(at, index - 3), index))?.[1]?.length ?? 0;
    if (types > 0) index += types;
    else if (redacted > 0) {
      region.literals.push({ start: index, from: index, to: index + redacted, stop: index + redacted });
      index += redacted;
    }
    // An apostrophe inside a word is not a quote.
    else if (quote > 0 && (word || character !== "'" || letters > 0 || index === at || !/\w/.test(line.charAt(index - 1)))) {
      let mark = line.slice(index, index + quote);
      // `""`, not the start of `"""`.
      if (mark.length === 3 && !mark.startsWith("\\") && line.indexOf(mark, index + 3) < 0 && /^["'`]*[,;)\]}]/.test(line.slice(index + 3, index + 10))) mark = mark.slice(0, 1);
      quoted(index - letters, index + mark.length, mark);
      if (mark === within) break;
      continue;
    } else if (CLOSING[character] !== undefined) {
      region.stack += CLOSING[character];
      index += 1;
    } else if (/[)\]}]/.test(character) && stack !== "") {
      region.stack = stack.slice(0, -1);
      index += 1;
      if (inBraces && !region.stack.includes("}")) {
        inBraces = false;
        region.from = index;
        region.before = region.stack;
        region.literals = [];
      }
    } else if (stack === "" && (config ? /[,\]}]/ : /[,;)\]}]/).test(character)) {
      // `def connect(password=None):` ends a word as well.
      if (!word || /^[)\]}]+[ \t]*[:{][ \t]*$/.test(line.slice(index, index + 20))) break;
      index += 1;
      continue;
    } else if (word && stack === "" && /^\/?>(?:$|[\s<])/.test(line.slice(index, index + 3)) && /["'}]/.test(line.charAt(index - 1))) break;
    else index += character === "\\" ? 2 : 1;
    region.to = Math.min(index, length);
  }
  if (inBraces) {
    region.from = region.to;
    region.literals = [];
  }
  return region;
}

const isReference = (value: string): boolean => REFERENCE.test(value);
const CONSTANT = /^(?:true|false|null)$/i;
/** A text in quotes that says nothing: it is empty, a reference or hidden already. */
const isBlank = (value: string, config: boolean): boolean =>
  value.trim() === "" || isReference(value) || WHOLE_REDACTION.test(value) || (config ? CONSTANT : TYPE_WORD).test(value);

/** The value with a sign in place of each text in quotes and each reference. */
function withoutLiterals(line: string, { from, to, literals }: Region): string {
  let text = "";
  let copied = from;
  for (const { start, stop } of literals) {
    text += line.slice(copied, start) + LITERAL;
    copied = stop;
  }
  return (text + line.slice(copied, to)).replace(REFERENCES, LITERAL).trim();
}

/** What stands between the operators of a text, or null when one of these parts is not an operand of code. */
function operands(text: string, separator: RegExp): string[] | null {
  const parts = ` ${text} `.split(separator).map((part) => part.trim());
  // An operator can end a line, or start one.
  const found = parts.filter((part, index) => part !== "" || (index > 0 && index < parts.length - 1));
  return found.every((part) => OPERAND.test(part)) ? found : null;
}

/** Whether a value is made of names, types, calls and operators, from its first character to its last. */
function isCode(value: string, key: SecretKey, terminated: boolean): boolean {
  if (value.length > 1_000) return false;
  // Go writes a list type as `[]byte`.
  let code = value.replace(/\[\](?=\w)/g, "");
  for (let before = ""; before !== code; ) {
    before = code;
    code = code.replace(BRACKETS, (match, ...found) => {
      const offset = found[4] as number;
      const content = (found.slice(0, 4) as (string | undefined)[]).find((part) => part !== undefined) ?? "";
      // The arguments of a call, and what they hold, may name anything. A list says as much as a value does.
      const free = /[\w!?.]$/.test(code.slice(0, offset)) || code.slice(0, offset).endsWith(GROUP) || /[([{]/.test(code.slice(0, offset))
        || (found[0] !== undefined && /^\s*(?:=>|[:{])/.test(code.slice(offset + match.length)));
      const parts = found[2] === undefined && content.includes(";") ? null : operands(content, INSIDE);
      return parts?.every((part) => free || isName(part, key, false)) === true ? GROUP : "\0";
    });
  }
  const parts = operands(code, TOP_LEVEL);
  return parts !== null && parts.length > 0 && parts.every((part) => isName(part, key, terminated));
}

/** Whether one operand can be told from a password. A bare word can not, unless something around it says that it is code. */
function isName(operand: string, { key, password, named, declared, tight }: SecretKey, terminated: boolean): boolean {
  if (operand.includes(LITERAL) || operand.includes(GROUP)) return true;
  const name = operand.replace(new RegExp(`^${PREFIX}`), "").replace(/[!?]+$/, "");
  if (TYPE_WORD.test(name)) return true;
  if (/^\d/.test(name)) return !password && (!named || terminated || declared);
  const parts = name.split(/[!?]?\.|::|->/);
  const last = parts.at(-1) ?? "";
  const secret = PASSWORD_KEY.test(last) || TOKEN_KEY.test(last);
  if (declared) return true;
  if (parts.length > 1) return CODE_ROOT.test(name) || secret || (!password && terminated);
  if (!terminated) return false;
  if (name.toLowerCase() === key.toLowerCase() && name !== name.toUpperCase()) return true;
  const compound = /[a-z][A-Z]/.test(name);
  if (secret && compound && !(password && tight)) return true;
  if (password || name.length > 24) return false;
  return (secret && name.includes("_")) || (!tight && (!ENV_KEY.test(key) || (compound && /^[A-Z]/.test(name))));
}

/** Whether the rest of a line, after a value that has the line for itself, shows that the value has ended. */
function endsValue(after: string, { config, operator }: SecretKey): boolean {
  if (after === "") return true;
  // The end of the object, or the next key of a JSON text.
  if (config) return /^[\s)\]}]*,?[\s)\]}]*$/.test(after) || (/["']/.test(operator) && /^[\s)\]}]*,\s*(?:["'][^"']*["']\s*:|\{)/.test(after));
  if (lengthAt(COMMENT, after, 0) > 0) return true;
  if (!TERMINATOR.test(after) || after.length > 1_000 || MORE_VALUES.test(after)) return false;
  const code = after.replace(/[ \t](?:\/\/|\/\*|#).*$/, "").replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, LITERAL).replace(REFERENCES, LITERAL);
  return code.split(/[()[\]{},;]+/).every((part) => operands(part, AFTER) !== null);
}

/** What to hide of a region, or null when it has to be hidden whole. */
function literalsOf(line: string, region: Region, key: SecretKey, { list, terminated }: { list: boolean; terminated: boolean }): Region["literals"] | null {
  const { config } = key;
  const value = withoutLiterals(line, region);
  const plain = line.slice(region.from, region.to).trim();
  const context = [...region.before].map((bracket, index) => `${index === 0 && list ? "" : "f"}${OPENING[bracket] ?? ""}`).join("");
  const closing = [...region.stack].reverse().join("");
  if (config) {
    const words = context !== "" || list ? value.split(/[\s,[\](){}]+/) : [value];
    if (!isReference(plain) && !words.every((word) => word === "" || word === LITERAL || CONSTANT.test(word))) return null;
  } else if (!isReference(plain) && !PLACEHOLDER.test(plain) && !isCode(context + value + closing, key, terminated)) return null;
  return region.literals.filter(({ start, from, to }) => {
    const literal = line.slice(from, to);
    const before = line.slice(Math.max(0, start - 40), start);
    const name = !config && ((LOOKUP.test(before) && LOOKUP_NAME.test(literal)) || (CALLED_WITH.test(before) && ARGUMENT_NAME.test(literal)));
    return !name && !isBlank(literal, config);
  });
}

/** How much text without a space goes on behind a value that is not code. The next key does not belong to it. */
function restOfWord(line: string, from: number, within: string | null): number {
  if (/^,["'`]?[\w$.-]+["'`]?[:=]/.test(line.slice(from, from + 100))) return 0;
  const word = /^\S*/.exec(line.slice(from))?.[0] ?? "";
  return (within === null ? word : (word.split(within, 1)[0] ?? "")).replace(/[,;)\]}"'`]+$/, "").length;
}

/** What to hide of the value that starts at `at`, and how it goes on after the line. */
function judgeValue(key: SecretKey, line: string, at: number, counts: { done: boolean }, outer: OpenValue | null): Judged {
  const { sign, leads, password, named, env, flag, tight, within, config } = key;
  const text = line.slice(at).trimEnd();
  const comparison = sign !== undefined && /^(?:==|!=)/.test(sign);
  const quote = /^[bfru@$]{0,2}\\*["'`]/i.test(text);
  const quotedKey = /["'`]/.test(key.operator);
  const lineOwned = leads && sign !== undefined && within === null;
  // An environment line keeps only its name: `export  X = 'a b' # c` becomes `export  X=[…]`.
  const envLine = env && leads && sign === "=" && !PLAIN_ENV_KEY.test(key.key);
  const goesOn = (until: Until | null): OpenValue | null => (until === null ? outer : { key, until, counts, outer });
  const keep = (until: Until | null = null): Judged => ({ spans: [], open: goesOn(until) });
  const hide = (from: number, to: number, until: Until | null, opening = ""): Judged => {
    const start = envLine && key.keyEnd !== null ? key.keyEnd : at + from;
    if (WHOLE_REDACTION.test(text.slice(from, to))) return keep(until);
    return { spans: [{ start, end: at + to, text: start < at + from ? `=${opening}[REDACTED:env_value]` : `[REDACTED:${key.kind}]`, counts }], open: goesOn(until) };
  };

  if (sign === undefined && !(named && !FLAG_PROSE.test(text))) return keep();
  if (text === "") return keep(sign === undefined || comparison || sign === "=>" ? null : { type: "next", list: false });
  if (comparison && !(quote && password)) return keep();
  if (sign === "=>" && !(quote && quotedKey)) return keep();
  // A key such as STRIPE_KEY names a secret in an environment, and a storage key in code.
  if (!named && !config) {
    if (!(envLine || tight || (quotedKey && (quote || text.startsWith("["))) || (leads && sign === ":" && !text.endsWith(",")))) return keep();
    if (/^(["'`]?)\d{1,4}\1[;,]?$/.test(text)) return keep();
  }
  if (BLOCK_MARK.test(text)) return keep(leads && sign === ":" ? { type: "indent" } : null);
  if (OBJECT.test(text)) return keep();
  const document = quote ? undefined : HERE_DOCUMENT.exec(text.slice(0, 1_000))?.[1];
  if (document !== undefined) return hide(0, text.length, { type: "word", word: document });

  const argument = flag || comparison || /[?&]$/.test(key.before);
  const word = argument || (tight && !(config && leads));
  const region = readRegion(line, at, { stack: "", mark: null }, key, word);
  const { stack, mark, to } = region;
  // A line can hold thousands of values, so what follows one of them is not read to its end.
  const after = line.slice(to, to + 1_001).trimEnd();
  // `x}y` and `x;y`: punctuation with text right behind it is part of the value. Code can have `token=x;y=1`.
  const glued = (to === at ? /^[,;)\]}]+[\w$@#%^~\\/]/ : tight ? /^[)\]}]+[\w$@#%^~\\/]/ : /^[;)\]}]+[\w$@#%^~\\/]/).test(after);
  if (to === at && !glued && !(lineOwned && /[^\s,;)\]}]/.test(text))) return keep();
  const value = line.slice(at, to);
  const terminated = TERMINATOR.test(after);
  const single = region.literals.length === 1 && region.literals[0]?.start === at && region.literals[0].stop === to;
  const list = /^[[(]/.test(value);
  const joined = JOINED_AFTER.test(value) || /[{[]$/.test(value);
  const literals = single || (argument ? isReference(value) || PLACEHOLDER.test(value) : stack === "" || joined) ? literalsOf(line, region, key, { list, terminated }) : null;
  const safe = literals !== null && to > at && !glued && (!lineOwned || (single && !config && !MORE_VALUES.test(after)) || endsValue(after, key));
  let whole = lineOwned && !safe ? text.length : to - at;
  // A value that is not code goes on behind punctuation with no space after it: `x;y z`.
  for (let rest = safe || lineOwned ? 0 : restOfWord(line, to, within); rest > 0; rest = restOfWord(line, at + whole, within)) {
    whole = readRegion(line, at + whole + rest, { stack: "", mark: null }, key, word).to - at;
  }

  let until: Until | null = null;
  const unfinished = { type: "value" as const, stack, mark: null, list, more: !config && joined, hidden: !safe, plain: false };
  if (within !== null || comparison) until = null;
  else if (mark !== null) {
    // Only text that can hold line breaks stays open: a template, a long string, and a value that has its line for itself.
    if (!mark.startsWith("\\") && (leads || mark.length === 3 || mark === "`")) until = { ...unfinished, mark };
  } else if (endsInBackslash(text) && whole === text.length) until = { type: "backslash" };
  else if (sign !== undefined && stack !== "" && (safe || list || joined)) until = unfinished;
  else if (sign !== undefined && stack === "" && (safe ? !terminated : lineOwned)) until = { ...unfinished, plain: lineOwned && !quote };
  if (!safe || (envLine && single && literals.length > 0)) {
    // The mark of a quote that stays open is kept: without it the next lines would read as text.
    const first = region.literals[0];
    return hide(mark !== null && first?.start === at && line.slice(at, first.from).endsWith(mark) ? first.from - at : 0, whole, until, mark ?? "");
  }
  return { spans: literals.map(({ from, to: end }) => ({ start: from, end, text: `[REDACTED:${key.kind}]`, counts })), open: goesOn(until) };
}

/** How much of `line` belongs to an open value. Null when the value ended before it. `end` is where other text starts. */
function continueValue(open: OpenValue, line: string): (Judged & { end: number }) | null {
  const { key, until, counts, outer } = open;
  const { from, indent } = textStart(line, key.margin);
  const length = line.trimEnd().length;
  const blank = from >= length;
  const hidden = (start: number, end: number): Span[] => (start >= end ? [] : [{ start, end, text: `[REDACTED:${key.kind}]`, counts }]);
  const all = (next: OpenValue | null): Judged & { end: number } => ({ spans: hidden(from, length), open: next, end: line.length });
  switch (until.type) {
    case "indent":
      return blank || indent > key.column ? all(open) : null;
    case "backslash":
      if (key.flag || !key.leads) {
        // Only the rest of the word belongs to an argument.
        const { to } = readRegion(line, from, { stack: "", mark: null }, key, true);
        if (to === from || /[ \t]/.test(line.slice(from - indent, from))) return null;
        if (to < length) return { spans: hidden(from, to), open: outer, end: to };
      }
      return all(endsInBackslash(line.trimEnd()) ? open : outer);
    case "word":
      return new RegExp(String.raw`^${until.word}\b[\s;,)"'\x60]*$`).test(line.slice(from)) ? { spans: [], open: outer, end: line.length } : all(open);
    case "next": {
      if (blank) return { spans: [], open, end: line.length };
      const item = /^-[ \t]+/.exec(line.slice(from))?.[0].length ?? 0;
      const value = from + item;
      const quote = /^["'`]/.test(line.slice(from));
      if (item > 0 ? indent < key.column : until.list || !(indent > key.column || quote)) return null;
      // `if token:` has code below it, and no value.
      if (item === 0 && (/^[}\])]/.test(line.slice(from)) || (key.sign === ":" && !key.leads && !quote))) return null;
      if (MAPPING.test(line.slice(value))) return item > 0 ? { spans: [], open, end: value } : null;
      const list: OpenValue | null = item > 0 ? { ...open, until: { type: "next", list: true } } : outer;
      return { ...judgeValue({ ...key, keyEnd: null }, line, value, item > 0 ? { done: false } : counts, list), end: line.length };
    }
    case "value": {
      if (blank) return { spans: [], open, end: line.length };
      const text = line.slice(from, length);
      if (until.stack === "" && until.mark === null) {
        if (until.plain && until.hidden) return indent > key.column ? all(open) : null;
        // `"a"` on one line and `"b"` on the next are one string in C and Python.
        const adjacent = indent > key.column && /^[bfru]{0,2}(["'`]).*\1[ \t]*(?![ \t]*[:=])/i.test(text);
        if (key.config || !(until.more || adjacent || JOINED_BEFORE.test(text))) return until.plain && indent > key.column ? all(open) : null;
      }
      const region = readRegion(line, from, until, key, key.tight && !(key.config && key.leads));
      const terminated = TERMINATOR.test(line.slice(region.to));
      const literals = until.hidden ? null : literalsOf(line, region, key, { list: until.list, terminated });
      const value = line.slice(region.from, region.to);
      const spans = literals?.flatMap((literal) => hidden(literal.from, literal.to)) ?? [];
      if (literals === null) {
        // The quote that was open closes here, and its mark is kept as well.
        const first = until.mark === null ? undefined : region.literals[0];
        const rest = first === undefined ? region.from : first.stop;
        if (first !== undefined) spans.push(...hidden(first.from, first.to));
        if (/[^\s)\]},;]/.test(line.slice(rest, region.to))) spans.push(...hidden(rest + line.slice(rest).search(/\S/), region.to));
      }
      const ended = region.stack === "" && region.mark === null && terminated;
      const next: Until = { ...until, stack: region.stack, mark: region.mark, more: !key.config && JOINED_AFTER.test(value), hidden: literals === null };
      return { spans, open: ended ? outer : { ...open, until: next }, end: region.from === region.to ? from : region.to };
    }
  }
}

function scanLine(line: string, before: OpenValue | null, config: boolean): Judged {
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
  const encoded = line.includes("\\") ? encodedStrings(line) : [];
  for (const span of encodedValues(encoded)) spans.push(span);
  let quote: string | null = null;
  let read = 0;
  NAMED.lastIndex = 0;
  for (let match = NAMED.exec(line); match !== null; match = NAMED.exec(line)) {
    quote = openQuote(line, read, match.index, quote);
    read = match.index;
    // `encodedValues` reads a string with escapes, as the text it holds.
    while ((encoded[0]?.to ?? Infinity) <= match.index) encoded.shift();
    if (quote === '"' && (encoded[0]?.from ?? Infinity) <= match.index) continue;
    const found = secretKey(line, match.index, match.index + match[0].length, quote, config);
    if (found === null) continue;
    const judged = judgeValue(found.key, line, found.at, { done: false }, null);
    for (const span of judged.spans) spans.push(span);
    if (judged.open !== null && match.index >= end) open = judged.open;
    const last = judged.spans.at(-1);
    if (last !== undefined) NAMED.lastIndex = Math.max(NAMED.lastIndex, last.end);
  }
  return { spans, open };
}

/** What a line of a .properties file leaves open. */
interface OpenPropertyValue {
  property: OpenProperty;
  counts: { done: boolean };
  /** An earlier line holds a part of the value. */
  started: boolean;
  /** A secret inside the value of a key that names none: `jaas.config=… password="x"`. */
  inner: OpenValue | null;
}

/** The last name of a property's key: `users[0].password`, `app.secret[1]`. */
const PROPERTY_NAME = /([\w-]+)["']?(?:\[\d+\])*$/;
/** `# Secret key`: a word of a comment, not a setting that is commented out. */
const COMMENT_WORDS = /^[a-z]+\W?$|\s\S/;

/** A line of a .properties file. The value of a secret key is hidden to its end, whatever it looks like. */
function scanProperty(line: string, before: OpenPropertyValue | null): { spans: Span[]; open: OpenPropertyValue | null } {
  const property = readPropertyLine(line, before?.property ?? null);
  if (property === null) return { spans: [], open: null };
  const { key, part, comment, goesOn, at } = property;
  const { counts, started, inner } = (property.continued ? before : null) ?? { counts: { done: false }, started: false, inner: null };
  const value = property.value.trimEnd();
  const goOn = (next: OpenValue | null): OpenPropertyValue | null =>
    goesOn ? { property, counts, started: started || value !== "", inner: next } : null;
  const secret = part === "key" ? null : secretOf(PROPERTY_NAME.exec(key.slice(-200))?.[1] ?? "");
  if (secret === null || (comment && property.spaced && COMMENT_WORDS.test(value))) {
    const { spans, open } = scanLine(line, inner, true);
    return { spans, open: goOn(open) };
  }
  const said = !started && !goesOn && isBlank(value.replace(/^(["'])(.*)\1$/, "$2"), true);
  if (value === "" || said || WHOLE_REDACTION.test(value)) return { spans: [], open: goOn(null) };
  return { spans: [{ start: at, end: goesOn ? line.length : at + value.length, text: `[REDACTED:${secret.kind}]`, counts }], open: goOn(null) };
}

/** The parts of a line between quotes that hold an escaped line break or quote. */
function encodedStrings(line: string): { from: number; to: number; string: string }[] {
  return [...line.matchAll(/(?:\\.|[^"\\])+/g)].map(({ 0: string, index }) => ({ from: index, to: index + string.length, string }))
    .filter(({ string }) => ENCODED.test(string));
}

/** The values inside encoded strings, which are read as the text they hold: `"config": "password: |\\n  x"`. */
function encodedValues(strings: ReturnType<typeof encodedStrings>): Span[] {
  const spans: Span[] = [];
  for (const { string, from: index } of strings) {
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
      const found = scanLine(part, open, false);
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

export interface NamedValueRedactor {
  redact(line: string, side?: "+" | "-" | " "): RedactionResult;
  /** The next line is not the one after the last line. */
  reset(): void;
}

/**
 * Hides named values line by line. A diff holds two texts, the old and the new file, that share their context lines,
 * so a value that is open in one of them says nothing about a line that belongs to the other one.
 */
function byLine<Open>(scan: (line: string, open: Open | null) => { spans: Span[]; open: Open | null }): NamedValueRedactor {
  let old: Open | null = null;
  let fresh: Open | null = null;
  return {
    redact(line, side = " ") {
      if (side !== " " || old === fresh) {
        const { spans, open } = scan(line, side === "-" ? old : fresh);
        if (side !== "+") old = open;
        if (side !== "-") fresh = open;
        return applySpans(line, spans);
      }
      const [before, after] = [scan(line, old), scan(line, fresh)];
      old = before.open;
      fresh = after.open;
      return applySpans(line, [...before.spans, ...after.spans]);
    },
    reset() {
      old = null;
      fresh = null;
    },
  };
}

/** `file` names the file that the lines are from. Without it they are read as text that can hold code. */
export function namedValueRedactor(file = ""): NamedValueRedactor {
  if (!PROPERTIES_FILE.test(file)) return byLine<OpenValue>((line, open) => scanLine(line, open, CONFIG_FILE.test(file)));
  const values = byLine(scanProperty);
  return {
    reset: values.reset,
    redact(text, side) {
      let count = 0;
      // A carriage return ends a line as well.
      const lines = text.split(/(?<=\r)/).map((line) => {
        const end = line.endsWith("\r") ? "\r" : "";
        const redacted = values.redact(line.slice(0, line.length - end.length), side);
        count += redacted.count;
        return redacted.text + end;
      });
      return { text: lines.join(""), count };
    },
  };
}
