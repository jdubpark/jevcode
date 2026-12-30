// The lines of a .properties file, read by the rules of java.util.Properties: a key ends at the first `=`, `:` or white
// space that no backslash escapes, and one `=` or `:` may stand between the white space after it. A line that ends in an
// odd number of backslashes goes on in the next one, whose leading white space is dropped. That can be in the key, before
// the separator or in the value. Quotes, brackets and comment signs mean nothing in a value.

export const PROPERTIES_FILE = /\.properties(?:\.[\w-]+)*$/i;

/** A property that goes on after its line. */
export interface OpenProperty {
  /** The key as far as it is read, without its escapes. */
  key: string;
  part: "key" | "separator" | "value";
  /** The property is commented out: each of its lines has a comment sign of its own. */
  comment: boolean;
}

export interface PropertyLine extends OpenProperty {
  /** The line belongs to the property of the line before it. */
  continued: boolean;
  goesOn: boolean;
  /** The text of the value on this line, without the backslash at its end. */
  value: string;
  /** Where that text starts. */
  at: number;
  /** Only white space stands between the key and the value. */
  spaced: boolean;
}

const SPACE = /[ \t\f]*/y;
const COMMENT = /[ \t\f]*[#!][#! \t\f]*/y;
const ESCAPE = /\\(?:u([\da-f]{4})|[^])?/iy;

const lengthAt = (pattern: RegExp, text: string, index: number): number => {
  pattern.lastIndex = index;
  return pattern.exec(text)?.[0].length ?? 0;
};

/** Whether a text goes on after its line: it ends in a backslash that is not escaped itself. */
export function endsInBackslash(text: string): boolean {
  let from = text.length;
  while (text[from - 1] === "\\") from -= 1;
  return (text.length - from) % 2 === 1;
}

/** Reads one line, without its line end. Null when it holds no property. */
export function readPropertyLine(line: string, before: OpenProperty | null): PropertyLine | null {
  // After a backslash a comment sign is text.
  const sign = before?.comment === false ? 0 : lengthAt(COMMENT, line, 0);
  const comment = sign > 0;
  const open = before?.comment === comment ? before : null;
  let at = sign + lengthAt(SPACE, line, sign);
  if (open === null && at === line.length) return null;

  let { key, part } = open ?? { key: "", part: "key" as const };
  let spaced = part !== "value";
  while (part === "key" && at < line.length) {
    const character = line.charAt(at);
    if (/[=: \t\f]/.test(character)) part = "separator";
    else if (character === "\\") {
      ESCAPE.lastIndex = at;
      const [unit = character, code] = ESCAPE.exec(line) ?? [];
      key += code === undefined ? unit.slice(1) : String.fromCharCode(Number.parseInt(code, 16));
      at += unit.length;
    } else {
      key += character;
      at += 1;
    }
  }
  // A backslash alone starts no property.
  if (key === "" && part === "key") return null;
  const goesOn = endsInBackslash(line);
  const end = goesOn ? line.length - 1 : line.length;
  if (part === "separator") {
    at += lengthAt(SPACE, line, at);
    if (/[=:]/.test(line.charAt(at))) {
      part = "value";
      spaced = false;
      at += 1 + lengthAt(SPACE, line, at + 1);
    } else if (at < end) part = "value";
  }
  return { key, part, comment, continued: open !== null, goesOn, value: line.slice(at, Math.max(at, end)), at, spaced };
}
