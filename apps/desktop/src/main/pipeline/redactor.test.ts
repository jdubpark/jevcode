import { describe, expect, it } from "vitest";

import { GitHunkDiffSchema } from "@jevcode/contracts";
import { diffHash } from "@jevcode/evidence-engine";

import {
  DIFF_TEXT_CAP_BYTES,
  capDiffText,
  isSecretPath,
  prepareDiffForStorage,
  redactEvidenceFact,
  redactText,
} from "./redactor.js";

const FILE_HEADER = [
  "diff --git a/src/big.ts b/src/big.ts",
  "--- a/src/big.ts",
  "+++ b/src/big.ts",
  "",
].join("\n");

function addedHunk(start: number, lines: number): string {
  const body = Array.from(
    { length: lines },
    (_, index) => `+export const line${start + index} = "${"x".repeat(32)}";\n`,
  ).join("");
  return `@@ -${start},0 +${start},${lines} @@\n${body}`;
}

describe("redactText", () => {
  it("redacts AWS access keys", () => {
    const result = redactText("key=AKIAIOSFODNN7EXAMPLE rest");
    expect(result.text).toContain("[REDACTED:aws_key]");
    expect(result.count).toBe(1);
  });

  it("redacts JWTs", () => {
    const result = redactText("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcDEFghiJkLmnOPqrsTUVwxyz");
    expect(result.text).toContain("[REDACTED:jwt]");
    expect(result.count).toBe(1);
  });

  it("redacts PEM private keys", () => {
    const text = [
      "-----BEGIN PRIVATE KEY-----",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7",
      "-----END PRIVATE KEY-----",
    ].join("\n");
    const result = redactText(text);
    expect(result.text).toContain("[REDACTED:private_key]");
    expect(result.text).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7");
  });

  it("redacts password= and token= assignments", () => {
    const result = redactText("curl -u admin --password=hunter2 --token=abc123 x");
    expect(result.text).toContain("password=[REDACTED:password]");
    expect(result.text).toContain("token=[REDACTED:token]");
    expect(result.text).not.toContain("hunter2");
    expect(result.text).not.toContain("abc123");
  });

  it("redacts .env-style KEY=VALUE lines", () => {
    const result = redactText("STRIPE_SECRET_KEY=sk_live_1234\nDB_PASSWORD=opensesame");
    expect(result.text).toContain("STRIPE_SECRET_KEY=[REDACTED:env_value]");
    expect(result.text).toContain("DB_PASSWORD=[REDACTED:env_value]");
    expect(result.text).not.toContain("sk_live_1234");
    expect(result.text).not.toContain("opensesame");
  });

  it("redacts a prefixed env line inside a diff and keeps the prefix", () => {
    expect(redactText("+STRIPE_KEY=sk_live_abc")).toEqual({
      text: "+STRIPE_KEY=[REDACTED:env_value]",
      count: 1,
    });
    const result = redactText("-DB_PASSWORD=old\n DB_PASSWORD=same\n+PORT=3000");
    expect(result.text).toBe(
      "-DB_PASSWORD=[REDACTED:env_value]\n DB_PASSWORD=[REDACTED:env_value]\n+PORT=3000",
    );
    expect(result.count).toBe(2);
  });

  it("counts multiple redactions and leaves benign text alone", () => {
    const result = redactText("plain command line, no secrets");
    expect(result).toEqual({ text: "plain command line, no secrets", count: 0 });
  });

  it("redacts indented and exported env lines and keeps the indentation", () => {
    expect(redactText("  STRIPE_KEY=sk_live_abc")).toEqual({
      text: "  STRIPE_KEY=[REDACTED:env_value]",
      count: 1,
    });
    expect(redactText("export STRIPE_KEY=sk_live_abc")).toEqual({
      text: "export STRIPE_KEY=[REDACTED:env_value]",
      count: 1,
    });
    expect(redactText("\texport  DB_PASSWORD = opensesame")).toEqual({
      text: "\texport  DB_PASSWORD=[REDACTED:env_value]",
      count: 1,
    });
  });

  it("keeps an env value on its own line", () => {
    expect(redactText("DEPLOY_KEY=\nnext line")).toEqual({
      text: "DEPLOY_KEY=\nnext line",
      count: 0,
    });
  });

  // One sample per rule (spec §4.3 rule 4): the first pass redacts it once,
  // and a second pass over the redacted text changes and counts nothing.
  const samples: [kind: string, input: string][] = [
    ["aws_key", "key=AKIAIOSFODNN7EXAMPLE rest"],
    ["jwt", "auth eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcDEFghiJkLmnOPqrsTUVwxyz"],
    ["private_key", "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0B\n-----END PRIVATE KEY-----"],
    ["github_token", `const t = "ghp_${"a".repeat(36)}";`],
    ["github_token", `GH=github_pat_${"B".repeat(22)}`],
    ["slack_token", "hook xoxb-1234567890-abcdefghij"],
    ["provider_key", `"apiKey": "sk-proj-${"b".repeat(24)}",`],
    ["provider_key", `stripe sk_live_${"c".repeat(16)}`],
    ["provider_key", `maps AIza${"d".repeat(35)}`],
    ["bearer", `Authorization: "Bearer ${"e".repeat(24)}"`],
    ["url_password", "DATABASE_URL=postgres://admin:hunter2secret@db.internal:5432/app"],
    ["aws_secret", `aws_secret_access_key = ${"F".repeat(40)}`],
    ["password", "mysql --password=hunter2"],
    ["token", "API_KEY=abc123"],
    ["env_value", "STRIPE_KEY=sk_live_abc"],
  ];

  for (const [kind, input] of samples) {
    it(`redacts a ${kind} sample once and a second pass is a no-op`, () => {
      const first = redactText(input);
      expect(first.count).toBe(1);
      expect(first.text).toContain(`[REDACTED:${kind}]`);
      expect(redactText(first.text)).toEqual({ text: first.text, count: 0 });
    });
  }

  it("counts API_KEY=abc123 once (spec §4.3 rule 4)", () => {
    expect(redactText("API_KEY=abc123")).toEqual({ text: "API_KEY=[REDACTED:token]", count: 1 });
  });

  it("counts a provider key under a token key once", () => {
    const key = `sk-proj-${"g".repeat(24)}`;
    for (const input of [`api_key: "${key}"`, `API_KEY=${key}`, `export OPENAI_API_KEY='${key}'`]) {
      const result = redactText(input);
      expect(result.count, input).toBe(1);
      expect(result.text, input).toContain("[REDACTED:provider_key]");
      expect(result.text, input).not.toContain(key);
    }
  });

  it("keeps the Bearer and URL shapes readable", () => {
    expect(redactText(`curl -H "Authorization: Bearer ${"h".repeat(20)}" x`).text).toBe(
      'curl -H "Authorization: Bearer [REDACTED:bearer]" x',
    );
    expect(redactText("redis://default:s3cretpass@cache:6379").text).toBe(
      "redis://default:[REDACTED:url_password]@cache:6379",
    );
    expect(redactText("see https://example.com/docs and git@github.com:org/repo").count).toBe(0);
  });
});

// Synthetic values only. Every line holds the planted value once.
const PLANTED = "Zx9mQ7planted";
const WORD = "correcthorse";
const LONG = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4";

describe("named and shaped secrets", () => {
  const secrets: [shape: string, line: string, secret: string][] = [
    ["JSON password", `{"user": "a", "password": "${PLANTED}", "port": 1}`, PLANTED],
    ["JSON token", `"token": "${PLANTED}"`, PLANTED],
    ["JSON api_key", `"api_key": "${PLANTED}",`, PLANTED],
    ["JSON client_secret", `{"client_secret": "${PLANTED}"}`, PLANTED],
    ["JSON inside a string", `{\\"password\\": \\"${PLANTED}\\"}`, PLANTED],
    ["JSON quote in the value", `"password": "a \\" ${PLANTED}"`, PLANTED],
    ["JSON far into a long line", `{"note": "a \\" b", "text": "${"x ".repeat(400)}", "password":"${PLANTED}"}`, PLANTED],
    ["YAML password", `password: ${PLANTED}`, PLANTED],
    ["YAML password of plain words", `  db_password: two words ${WORD}`, WORD],
    ["YAML secret of plain letters", `JWT_SECRET: ${WORD}`, WORD],
    ["YAML token of mixed-case letters", "api_key: QwErTyUiOpAsDf,", "QwErTyUiOpAsDf"],
    ["YAML client_secret", `client_secret: ${PLANTED}`, PLANTED],
    ["compose mapping", `      POSTGRES_PASSWORD: ${PLANTED}`, PLANTED],
    ["compose list", `      - POSTGRES_PASSWORD=${PLANTED}`, PLANTED],
    ["compose default", `POSTGRES_PASSWORD: \${DB_PASSWORD:-${PLANTED}}`, PLANTED],
    ["ini lower case", `db_password=${PLANTED}`, PLANTED],
    ["punctuation in the value", `token: ab;${PLANTED}`, PLANTED],
    ["connection string", `Server=x;Password=${PLANTED};User=y`, PLANTED],
    ["TypeScript constant", `const dbPassword = "${PLANTED}";`, PLANTED],
    ["TypeScript typed constant", `const clientSecret: string = '${PLANTED}';`, PLANTED],
    ["TypeScript property", `login({ user, password: "${PLANTED}" })`, PLANTED],
    ["TypeScript fallback", `password: process.env.DB_PASSWORD ?? "${PLANTED}",`, PLANTED],
    ["TypeScript comparison", `if (password === "${PLANTED}") {`, PLANTED],
    ["Python default", `SECRET_KEY = os.environ.get("SECRET_KEY", "${PLANTED}")`, PLANTED],
    ["Go declaration", `password := "${PLANTED}"`, PLANTED],
    ["PHP array", `'password' => '${PLANTED}',`, PLANTED],
    ["numbered env line, tab", `     1\tDB_PASSWORD=${PLANTED}`, PLANTED],
    ["numbered env line, arrow", `1→STRIPE_KEY=${PLANTED}`, PLANTED],
    ["env line from a search", `config/.env:12:STRIPE_KEY=${PLANTED}`, PLANTED],
    ["env context line from a search", `.env-3-STRIPE_KEY=${PLANTED}`, PLANTED],
    ["env line in an encoded string", `{"output":"PORT=1\\nDB_PASSWORD=${PLANTED}"}`, PLANTED],
    ["env value in a command", `docker run -e STRIPE_KEY=${PLANTED} image`, PLANTED],
    ["flag with a space", `deploy --password ${PLANTED} prod`, PLANTED],
    ["flag with =", `deploy --token=${PLANTED}`, PLANTED],
    ["curl -u", `curl -sSu admin:${PLANTED} https://x.test`, PLANTED],
    ["URL query", `https://x.test/?token=${PLANTED}&page=1`, PLANTED],
    ["URL password without a user", `redis://:${PLANTED}@cache:6379`, PLANTED],
    ["Basic auth", `Authorization: Basic YWRtaW46${LONG}`, LONG],
    ["short bearer", `token: Bearer ${PLANTED}`, PLANTED],
    ["registry token", `//registry.npmjs.org/:_authToken=${PLANTED}`, PLANTED],
    ["GitLab token", `glpat-${LONG.slice(0, 20)}`, LONG.slice(0, 20)],
    ["npm token", `npm_${LONG}abcd1234`, LONG],
    ["Hugging Face token", `hf_${LONG}abcdef`, LONG],
    ["SendGrid key", `SG.${LONG.slice(0, 22)}.${LONG}abcdefghijk`, LONG],
    ["Slack webhook", `https://hooks.slack.com/services/T000/B000/${LONG}`, LONG],
  ];
  it.each(secrets)("redacts %s once, and a second pass changes nothing", (_shape, line, secret) => {
    const first = redactText(line);
    expect(first.text).not.toContain(secret);
    expect(first.count).toBe(1);
    expect(redactText(first.text)).toEqual({ text: first.text, count: 0 });
  });

  it("keeps the text around a redacted value readable", () => {
    expect(redactText(`{"password": "${PLANTED}", "port": 1}`).text).toBe(
      '{"password": "[REDACTED:password]", "port": 1}',
    );
    expect(redactText(`     7\tDB_PASSWORD=${PLANTED}`).text).toBe(
      "     7\tDB_PASSWORD=[REDACTED:env_value]",
    );
  });

  it.each([
    "password: string;",
    "  password: string",
    "password?: string | null;",
    "secret: SecretStore",
    "token = getToken()",
    "const token = await fetchToken(user);",
    "apiKey: process.env.API_KEY,",
    'SECRET_KEY = os.environ["SECRET_KEY"]',
    "function verify(token: string): boolean {",
    "password: z.string().min(8),",
    "this.token = token;",
    "{ token: accessToken }",
    "token = request.token",
    'if (token === "function") {',
    "password: hashedPassword,",
    "POSTGRES_PASSWORD: ${DB_PASSWORD}",
    "token: ${{ secrets.GITHUB_TOKEN }}",
    "deploy --token $TOKEN",
    "the --token flag is required",
    "token: the session token the client sends",
    "maxTokens: 4096",
    'const STORAGE_KEY = "app.session";',
    'z.enum(["password", "token"])',
    'count === 1 ? "secret" : "secrets"',
    'console.log("Found token:", token);',
    "docker run -u 1000:1000 image",
    "Basic authentication is required",
    'password: ""',
  ])("leaves code and prose alone: %s", (line) => {
    expect(redactText(line)).toEqual({ text: line, count: 0 });
  });

  it("redacts a YAML password added in a stored diff", () => {
    const raw = `diff --git a/c.yml b/c.yml\n--- a/c.yml\n+++ b/c.yml\n@@ -1 +1,2 @@\n a: 1\n+db_password: ${PLANTED}\n`;
    const diff = prepareDiffForStorage("c.yml", raw);
    expect(diff.redactions).toBe(1);
    expect(diff.text).toContain("+db_password: [REDACTED:password]");
  });
});

describe("redactEvidenceFact", () => {
  it("redacts test failure messages", () => {
    const { fact, count } = redactEvidenceFact({
      type: "test_result",
      repoId: "r",
      sessionId: "s",
      runner: "vitest",
      command: "pnpm test",
      passed: 1,
      failed: 1,
      skipped: 0,
      failures: [
        {
          file: "auth.test.ts",
          testName: "login",
          message: "auth failed with token=deadbeef",
        },
      ],
      ts: "t",
    });
    expect(count).toBe(1);
    if (fact.type === "test_result") {
      expect(fact.failures[0]?.message).toContain("[REDACTED:token]");
    }
  });

  it("redacts command_executed command lines", () => {
    const { fact, count } = redactEvidenceFact({
      type: "command_executed",
      repoId: "r",
      sessionId: "s",
      command: "curl -H 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.a.b' x",
      exitCode: 0,
      isDestructive: false,
      ts: "t",
    });
    expect(count).toBe(1);
    if (fact.type === "command_executed") {
      expect(fact.command).toContain("[REDACTED:jwt]");
    }
  });
});

describe("isSecretPath", () => {
  it("matches secret files by basename", () => {
    for (const file of [
      ".env",
      ".env.local",
      "config/.env.production",
      "certs/server.pem",
      "deploy/app.key",
      "home/.ssh/id_rsa",
      "id_rsa.pub", // R3's id_rsa* keeps the public half too
      "home/.ssh/id_ed25519",
      "home/.ssh/id_ed25519_work",
      "id_ecdsa",
      "id_dsa",
      "certs/client.p12",
      "certs/client.PFX",
      "android/release.jks",
      "android/app.keystore",
      ".npmrc",
      "home/.netrc",
      ".pgpass",
      ".pypirc",
      "home/.pypirc",
      "credentials",
      "home/.aws/credentials",
      "CREDENTIALS",
    ]) {
      expect(isSecretPath(file), file).toBe(true);
    }
    for (const file of [
      "src/env.ts",
      "src/keyboard.ts",
      "docs/pem-notes.md",
      "src/.environment/readme.md",
      "home/.ssh/id_ed25519.pub",
      "id_ecdsa.pub",
      "id_dsa.pub",
      "home/.ssh/id_ed25519-cert.pub",
      "src/keystore.ts",
      "docs/npmrc.md",
      "src/.npmrc.ts",
      "src/pypirc.ts",
      "credentials.json",
      "src/credentials.ts",
      "aws-credentials",
    ]) {
      expect(isSecretPath(file), file).toBe(false);
    }
  });
});

describe("capDiffText", () => {
  it("returns a diff under the cap unchanged", () => {
    const diff = FILE_HEADER + addedHunk(1, 3);
    expect(capDiffText(diff)).toEqual({ text: diff, truncated: false });
  });

  it("cuts a 40 KiB two-hunk diff before the second @@ header", () => {
    const first = addedHunk(1, 345);
    const second = addedHunk(1000, 345);
    const diff = FILE_HEADER + first + second;
    expect(Buffer.byteLength(diff)).toBeGreaterThan(40 * 1024);
    expect(Buffer.byteLength(FILE_HEADER + first)).toBeLessThan(DIFF_TEXT_CAP_BYTES);

    const capped = capDiffText(diff);
    expect(capped).toEqual({ text: FILE_HEADER + first, truncated: true });
  });

  it("keeps the header and whole lines of a first hunk larger than the cap", () => {
    const diff = FILE_HEADER + addedHunk(1, 1000);
    const capped = capDiffText(diff);
    expect(capped.truncated).toBe(true);
    expect(Buffer.byteLength(capped.text)).toBeLessThanOrEqual(DIFF_TEXT_CAP_BYTES);
    expect(capped.text.startsWith(FILE_HEADER + "@@ -1,0 +1,1000 @@\n")).toBe(true);
    expect(capped.text.endsWith("\n")).toBe(true);
    expect(diff.startsWith(capped.text)).toBe(true);
  });
});

describe("prepareDiffForStorage", () => {
  const raw = [
    "diff --git a/.env.local b/.env.local",
    "--- a/.env.local",
    "+++ b/.env.local",
    "@@ -1 +1 @@",
    "-STRIPE_KEY=sk_live_old",
    "+STRIPE_KEY=sk_live_abc",
    "",
  ].join("\n");

  it("withholds a secret path and stores no text", () => {
    const diff = prepareDiffForStorage(".env.local", raw);
    expect(diff).toEqual({
      hash: diffHash(raw),
      bytes: Buffer.byteLength(raw),
      truncated: false,
      redactions: 0,
      withheld: "secret_path",
    });
    expect(GitHunkDiffSchema.safeParse(diff).success).toBe(true);
  });

  it("redacts every line after its diff prefix and hashes the raw diff", () => {
    const diff = prepareDiffForStorage("src/config.ts", raw);
    expect(diff.hash).toBe(diffHash(raw));
    expect(diff.redactions).toBe(2);
    expect(diff.truncated).toBe(false);
    expect(diff.text).toContain("+STRIPE_KEY=[REDACTED:env_value]");
    expect(diff.text).toContain("-STRIPE_KEY=[REDACTED:env_value]");
    expect(diff.text).not.toContain("sk_live");
    expect(GitHunkDiffSchema.safeParse(diff).success).toBe(true);
  });

  it("withholds .pypirc and credentials files", () => {
    for (const file of [".pypirc", "home/.aws/credentials"]) {
      expect(prepareDiffForStorage(file, raw), file).toEqual({
        hash: diffHash(raw),
        bytes: Buffer.byteLength(raw),
        truncated: false,
        redactions: 0,
        withheld: "secret_path",
      });
    }
  });

  function addedLineDiff(line: string): string {
    return [
      "diff --git a/src/x.ts b/src/x.ts",
      "index 1111111..2222222 100644",
      "--- a/src/x.ts",
      "+++ b/src/x.ts",
      "@@ -1 +1,2 @@",
      " export const x = 1;",
      `+${line}`,
      "",
    ].join("\n");
  }

  // The lane review's probe (0 redactions before this fix): each secret is
  // redacted inside a hunk line and none of it is stored.
  const probes: [line: string, secret: string][] = [
    [`const t = "ghp_${"a".repeat(36)}";`, `ghp_${"a".repeat(36)}`],
    [`"apiKey": "sk-proj-${"b".repeat(24)}",`, `sk-proj-${"b".repeat(24)}`],
    [`Authorization: "Bearer ${"c".repeat(24)}"`, "c".repeat(24)],
    ["DATABASE_URL=postgres://admin:hunter2secret@db.internal/app", "hunter2secret"],
    [`export STRIPE_KEY=sk_live_${"d".repeat(24)}`, `sk_live_${"d".repeat(24)}`],
    [`  STRIPE_KEY=sk_live_${"e".repeat(24)}`, `sk_live_${"e".repeat(24)}`],
    [`aws_secret_access_key = ${"F".repeat(40)}`, "F".repeat(40)],
  ];

  for (const [line, secret] of probes) {
    it(`stores ${line.slice(0, 28)}… with its secret redacted`, () => {
      const diff = prepareDiffForStorage("src/x.ts", addedLineDiff(line));
      expect(diff.redactions).toBe(1);
      expect(diff.text).not.toContain(secret);
      expect(diff.text).toContain("[REDACTED:");
    });
  }

  it("treats ---/+++ as headers only in the header block", () => {
    const diff = [
      "diff --git a/deploy/notes.sql b/deploy/notes.sql",
      "index 1111111..2222222 100644",
      "--- a/deploy/notes.sql",
      "+++ b/deploy/notes.sql",
      "@@ -1,3 +1,3 @@",
      " -- connection notes",
      "--- password=hunter2",
      "+++ token=abc123",
      " -- end",
      "",
    ].join("\n");
    expect(prepareDiffForStorage("deploy/notes.sql", diff)).toEqual({
      hash: diffHash(diff),
      bytes: Buffer.byteLength(diff),
      text: [
        "diff --git a/deploy/notes.sql b/deploy/notes.sql",
        "index 1111111..2222222 100644",
        "--- a/deploy/notes.sql",
        "+++ b/deploy/notes.sql",
        "@@ -1,3 +1,3 @@",
        " -- connection notes",
        "--- password=[REDACTED:password]",
        "+++ token=[REDACTED:token]",
        " -- end",
        "",
      ].join("\n"),
      truncated: false,
      redactions: 2,
    });
  });

  it("keeps structure lines verbatim and redacts the hunk heading", () => {
    const diff = [
      "diff --git a/scripts/deploy.sh b/scripts/deploy.sh",
      "index 1111111..2222222 100755",
      "--- a/scripts/deploy.sh",
      "+++ b/scripts/deploy.sh",
      "@@ -10 +10 @@ export STRIPE_KEY=sk_live_abc",
      "-echo deploy",
      "\\ No newline at end of file",
      "+echo deploying",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    const stored = prepareDiffForStorage("scripts/deploy.sh", diff);
    expect(stored.redactions).toBe(1);
    expect(stored.text).toBe(
      diff.replace("STRIPE_KEY=sk_live_abc", "STRIPE_KEY=[REDACTED:env_value]"),
    );

    const binary = [
      "diff --git a/assets/token=v2.png b/assets/token=v2.png",
      "index 1111111..2222222 100644",
      "Binary files a/assets/token=v2.png and b/assets/token=v2.png differ",
      "",
    ].join("\n");
    expect(prepareDiffForStorage("assets/token=v2.png", binary)).toMatchObject({
      text: binary,
      redactions: 0,
    });
  });

  it("counts only the redactions in the stored text of a capped diff", () => {
    const kept = FILE_HEADER + "@@ -1,0 +1,1 @@\n+API_KEY=abc123\n" + addedHunk(10, 345);
    // The third hunk overflows the cap, so the cut drops it with its secret.
    const cutBody = addedHunk(2001, 345).replace(/^@@[^\n]*\n/, "");
    const diff = `${kept}@@ -2000,0 +2000,346 @@\n+API_KEY=zzz999\n${cutBody}`;
    expect(Buffer.byteLength(kept)).toBeLessThan(DIFF_TEXT_CAP_BYTES);
    expect(Buffer.byteLength(diff)).toBeGreaterThan(DIFF_TEXT_CAP_BYTES);

    const stored = prepareDiffForStorage("src/big.ts", diff);
    expect(stored.truncated).toBe(true);
    expect(stored.text).toBe(kept.replace("API_KEY=abc123", "API_KEY=[REDACTED:token]"));
    expect(stored.redactions).toBe(1);
  });

  it("withholds an id_ed25519 private key and stores its .pub diff", () => {
    const key = [
      "diff --git a/deploy/id_ed25519 b/deploy/id_ed25519",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/deploy/id_ed25519",
      "@@ -0,0 +1,3 @@",
      "+-----BEGIN OPENSSH PRIVATE KEY-----",
      "+b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
      "+-----END OPENSSH PRIVATE KEY-----",
      "",
    ].join("\n");
    expect(prepareDiffForStorage("deploy/id_ed25519", key)).toEqual({
      hash: diffHash(key),
      bytes: Buffer.byteLength(key),
      truncated: false,
      redactions: 0,
      withheld: "secret_path",
    });

    const pub = [
      "diff --git a/deploy/id_ed25519.pub b/deploy/id_ed25519.pub",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/deploy/id_ed25519.pub",
      "@@ -0,0 +1 @@",
      "+ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGtestkeytestkeytestkeytestkeytestkeytestkey deploy@example.com",
      "",
    ].join("\n");
    expect(prepareDiffForStorage("deploy/id_ed25519.pub", pub)).toEqual({
      hash: diffHash(pub),
      bytes: Buffer.byteLength(pub),
      text: pub,
      truncated: false,
      redactions: 0,
    });
  });

  it("replaces a private key inside a source file with one counted line", () => {
    const withKey = [
      "diff --git a/src/config.ts b/src/config.ts",
      "--- a/src/config.ts",
      "+++ b/src/config.ts",
      "@@ -1,2 +1,7 @@",
      ' export const issuer = "https://auth.example.com";',
      "+export const signingKey = `",
      "+-----BEGIN RSA PRIVATE KEY-----",
      "+MIIEowIBAAKCAQEAtestkeytestkeytestkeytestkeytestkeytestkeytest01",
      "+testkeytestkeytestkeytestkeytestkeytestkeytestkeytestkeytest02==",
      "+-----END RSA PRIVATE KEY-----`;",
      ' export const audience = "jevcode";',
      "",
    ].join("\n");
    expect(prepareDiffForStorage("src/config.ts", withKey)).toEqual({
      hash: diffHash(withKey),
      bytes: Buffer.byteLength(withKey),
      text: [
        "diff --git a/src/config.ts b/src/config.ts",
        "--- a/src/config.ts",
        "+++ b/src/config.ts",
        "@@ -1,2 +1,7 @@",
        ' export const issuer = "https://auth.example.com";',
        "+export const signingKey = `",
        "+[REDACTED:private_key]",
        ' export const audience = "jevcode";',
        "",
      ].join("\n"),
      truncated: false,
      redactions: 1,
    });
  });

  it("redacts a private key block that its hunk cuts off before the END line", () => {
    const partial = [
      "diff --git a/deploy/key.txt b/deploy/key.txt",
      "--- a/deploy/key.txt",
      "+++ b/deploy/key.txt",
      "@@ -1,3 +1,3 @@",
      " -----BEGIN OPENSSH PRIVATE KEY-----",
      "-b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
      "+QyNTUxOQAAACBtestkeytestkeytestkeytestkeytestkeytestkeytestkeyAAAAJgAAA",
      " AAAAC3NzaC1lZDI1NTE5AAAAIGtestkeytestkeytestkeytestkeytestkeytestkey",
      "@@ -9,2 +9,2 @@",
      "-# rotated 2026-01-01",
      "+# rotated 2026-09-28",
      " # owner: platform",
      "",
    ].join("\n");
    const diff = prepareDiffForStorage("deploy/key.txt", partial);
    expect(diff.redactions).toBe(1);
    expect(diff.text).toBe(
      [
        "diff --git a/deploy/key.txt b/deploy/key.txt",
        "--- a/deploy/key.txt",
        "+++ b/deploy/key.txt",
        "@@ -1,3 +1,3 @@",
        " [REDACTED:private_key]",
        "@@ -9,2 +9,2 @@",
        "-# rotated 2026-01-01",
        "+# rotated 2026-09-28",
        " # owner: platform",
        "",
      ].join("\n"),
    );
  });

  it("keeps public certificate and public key blocks", () => {
    const publicBlocks = [
      "diff --git a/src/tls.ts b/src/tls.ts",
      "--- a/src/tls.ts",
      "+++ b/src/tls.ts",
      "@@ -1 +1,8 @@",
      " export const caBundle = `",
      "+-----BEGIN CERTIFICATE-----",
      "+MIIBszCCAVmgAwIBAgIUtestcerttestcerttestcerttestcertMAoGCCqGSM49BAMC",
      "+-----END CERTIFICATE-----",
      "+-----BEGIN PUBLIC KEY-----",
      "+MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtestpubtestpubtestpubtestpubtest",
      "+-----END PUBLIC KEY-----",
      "+`;",
      "",
    ].join("\n");
    expect(prepareDiffForStorage("src/tls.ts", publicBlocks)).toEqual({
      hash: diffHash(publicBlocks),
      bytes: Buffer.byteLength(publicBlocks),
      text: publicBlocks,
      truncated: false,
      redactions: 0,
    });
  });
});
