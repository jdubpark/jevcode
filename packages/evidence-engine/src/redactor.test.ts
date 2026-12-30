import { describe, expect, it } from "vitest";
import { prepareDiffForStorage, redactText } from "./redactor.js";

const PLANTED = "Zx9mQ7planted";

describe("a secret read from the environment", () => {
  it("keeps the name of the next property and still hides a fallback", () => {
    const next = `const opts = { clientSecret: process.env.CLIENT_SECRET, "timeout": 30 };`;
    expect(redactText(next).text).toBe(next);
    expect(redactText(`const opts = { clientSecret: process.env.CLIENT_SECRET, "password": "${PLANTED}" };`).text)
      .toBe(`const opts = { clientSecret: process.env.CLIENT_SECRET, "password": "[REDACTED:password]" };`);
    expect(redactText(`const opts = { clientSecret: env("CLIENT_SECRET", "${PLANTED}"), "timeout": 30 };`).text)
      .toBe(`const opts = { clientSecret: env("CLIENT_SECRET", "[REDACTED:token]"), "timeout": 30 };`);
  });
});

describe("a value of a key that names a secret", () => {
  /** What is left of a line of a file: read whole, added in a diff, and in a file that Git does not know. */
  const stored = (file: string, line: string): string[] => [
    redactText(`name: x\n${line}\nlast: x`, file).text,
    prepareDiffForStorage(file, `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1,2 @@\n name: x\n+${line}\n`).text ?? "",
    prepareDiffForStorage(file, `New file: ${file}\n${line}\n`).text ?? "",
  ];

  it.each([
    `true!${PLANTED}`, `null|${PLANTED}`, `true ${PLANTED}`, `true, ${PLANTED}`, `\${NAME}${PLANTED}`, `\${NAME} ${PLANTED}`, `$${PLANTED}`,
    `getToken()${PLANTED}`, `getToken() ${PLANTED}`, `env.name ${PLANTED}`, `string;${PLANTED}`, `}${PLANTED}`, `{a}${PLANTED}`, `[a]${PLANTED}`,
    `correct horse ${PLANTED}`, `=${PLANTED}`, `"a"${PLANTED}`,
  ])("hides %s, because only its start reads as code", (value) => {
    for (const file of ["config.yml", "config.json", "app.properties", "notes.txt", "app.ts"]) {
      for (const line of [`db_password: ${value}`, `  client_secret = ${value}`, `API_KEY=${value}`]) {
        for (const text of stored(file, line)) {
          expect(text).not.toContain(PLANTED);
          expect(redactText(text, file)).toEqual({ text, count: 0 });
        }
      }
    }
  });

  it("takes nothing in a configuration file for code, except a reference", () => {
    const kept = [
      "password:", 'password: ""', "password: true", "api_key: False", "secret: null", "password: ${DB_PASSWORD}",
      'token: "${{ secrets.TOKEN }}"', "db: { password: null, user: x }", '"token": null,',
    ];
    for (const line of kept) for (const text of stored("config.yml", line)) expect(text).toContain(line);
    const code = [
      "password: getToken()", "token: settings.token", "secret: SecretStore,", "password: string", "auth_token: 4096",
      "token: [hunter, null]", "password: ${DB_PASSWORD:-hunter}",
    ];
    for (const line of code) {
      for (const file of ["config.yml", "config.toml.example", "settings.json"]) {
        for (const text of stored(file, line)) expect(text).toContain(`${line.slice(0, line.indexOf(":"))}: [REDACTED:`);
      }
    }
    expect(redactText("token: getToken(),", "app.ts").text).toBe("token: getToken(),");
  });

  it("hides random values", () => {
    const characters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*()_-+=[]{}|;:,.<>?/~";
    let seed = 7;
    const next = (): string => {
      seed = (seed * 48_271) % 2_147_483_647;
      return characters.charAt(seed % characters.length);
    };
    const shown: string[] = [];
    for (let count = 0; count < 2_000; count += 1) {
      const value = Array.from({ length: 16 }, next).join("");
      for (const line of [`password: ${value}`, `DB_PASSWORD=${value}`, `secret: "${value}",`, `run --token ${value} now`]) {
        for (const file of ["config.yml", "app.ts"]) {
          const { text } = redactText(line, file);
          if (Array.from({ length: 11 }, (_, at) => value.slice(at, at + 6)).some((part) => text.includes(part))) shown.push(`${file}: ${line}`);
        }
      }
    }
    expect(shown).toEqual([]);
  });
});

describe("a secret value over several lines", () => {
  // Every line with the planted text belongs to the value. "visible" follows it.
  const texts: Record<string, string> = {
    "YAML block text": `db:\n  password: |-\n    ${PLANTED} one\n\n      note: ${PLANTED}\n  user: visible`,
    "YAML folded text in a list": `- name: a\n  client_secret: !!str >+ # note\n    ${PLANTED}\n  user: visible`,
    "YAML plain text": `password: ${PLANTED} one\n  ${PLANTED} two\nuser: visible`,
    "YAML text under its key": `password:\n  ${PLANTED} one\n  ${PLANTED}\nuser: visible`,
    "YAML quoted text": `password: "${PLANTED} \\" one\n\n  ${PLANTED}"\nuser: visible`,
    "YAML single quotes": `password: 'it''s ${PLANTED}\n  ${PLANTED}'\nuser: visible`,
    "a YAML list": `api_key:\n  - ${PLANTED}\n  - |\n    ${PLANTED}\n  - "${PLANTED}"\nuser: visible`,
    "a JSON list": `{\n  "password": [\n    "${PLANTED}",\n    "${PLANTED}"\n  ],\n  "user": "visible"\n}`,
    "a JSON value on its own line": `{\n  "password":\n    "${PLANTED}",\n  "user": "visible"\n}`,
    "TOML basic text": `password = """\n${PLANTED} "one"\n${PLANTED}"""\nuser = "visible"`,
    "TOML literal text": `password = '''${PLANTED}\n  ${PLANTED}'''\nuser = "visible"`,
    "a properties value": `spring.datasource.password=${PLANTED} one \\\n    ${PLANTED}\\\n    ${PLANTED}\nuser=visible`,
    "shell quotes": `export DB_PASSWORD="${PLANTED} one\n${PLANTED}"\nUSER=visible`,
    "shell parts": `password="a"${PLANTED}'${PLANTED} two'\nUSER=visible`,
    "a shell here-document": `API_KEY=$(cat <<'EOF'\n${PLANTED}\n  ${PLANTED}\nEOF\n)\nUSER=visible`,
    "a shell line that goes on": `docker run --password ${PLANTED}\\\n${PLANTED} --user visible`,
    "joined strings": `const password =\n  "${PLANTED}" +\n  "${PLANTED}";\nconst user = "visible";`,
    "a template": `const token = \`${PLANTED}\n${PLANTED}\`;\nconst user = "visible";`,
  };
  const diff = (lines: string[], header: string) => ["diff --git a/x b/x", "--- a/x", "+++ b/x", header, ...lines, ""].join("\n");

  it.each(Object.keys(texts))("hides %s, in a file, a listing, a diff and an encoded string", (name) => {
    const text = texts[name] ?? "";
    const lines = text.split("\n");
    const n = lines.length;
    const listing = lines.map((line, index) => `${String(index + 98).padStart(6)}\t${line}`).join("\n");
    const results = [
      redactText(text),
      redactText(listing),
      redactText(lines.map((line) => `+${line}`).join("\n")),
      ...[
        diff(lines.map((line) => `+${line}`), `@@ -0,0 +1,${n} @@`),
        diff(lines.map((line) => `-${line}`), `@@ -1,${n} +0,0 @@`),
        diff(lines.map((line) => ` ${line}`), `@@ -1,${n} +1,${n} @@`),
        diff(lines.flatMap((line, index) => index % 2 === 1 ? [`-${line}`, `+${line}`] : [` ${line}`]), `@@ -1,${n} +1,${n} @@`),
      ].map((raw) => ({ text: prepareDiffForStorage("x.txt", raw).text ?? "", raw })),
    ];
    for (const result of results) {
      expect(result.text).not.toContain(PLANTED);
      expect(result.text).toContain("visible");
      expect(redactText(result.text)).toEqual({ text: result.text, count: 0 });
    }
    expect(results[0]?.text.split("\n")).toHaveLength(n);
    expect(redactText(JSON.stringify({ type: "tool", text })).text).not.toContain(PLANTED);
  });

  it("counts a value once and keeps its shape", () => {
    expect(redactText(`password: |\n  ${PLANTED}\n\n  ${PLANTED}\nuser: visible`))
      .toEqual({ text: "password: |\n  [REDACTED:password]\n\n  [REDACTED:password]\nuser: visible", count: 1 });
  });

  it("keeps the old and the new file apart, and reads a key in the heading of a hunk", () => {
    const stored = prepareDiffForStorage("x.yaml", diff([`-  ${PLANTED}`, "+other: |", "+  visible", "   both"], "@@ -3,2 +3,3 @@ password: |"));
    expect(stored.text?.split("\n").slice(4)).toEqual(["-  [REDACTED:password]", "+other: |", "+  visible", "   [REDACTED:password]", ""]);
  });

  it("does not take code, a schema or the next property for the rest of a value", () => {
    for (const text of [
      "interface A {\n  token:\n    | string\n    | null;\n  user: string;\n}",
      "const token =\n  await getToken();\nconst user = 1;",
      "password:\n  type: string\n  minLength: 8",
      "secret:\n  name: app\n  key: password",
      "DB_PASSWORD=\nUSER=x",
      "const apiKey = config.get(\"apiKey\", {\n  infer: true,\n});",
    ]) expect(redactText(text)).toEqual({ text, count: 0 });
    expect(redactText('  [true, { API_KEY: "abc" }, "on"],\n  [false, {}, "off"],').text)
      .toBe('  [true, { API_KEY: "[REDACTED:token]" }, "on"],\n  [false, {}, "off"],');
  });
});
