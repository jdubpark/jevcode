import { describe, expect, it } from "vitest";
import { redactText } from "./redactor.js";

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
