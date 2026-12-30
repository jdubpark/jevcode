import { defineConfig } from "vitest/config";

export default defineConfig({
  // The root tsconfig has no jsx setting; renderer .tsx tests need the automatic runtime.
  esbuild: { jsx: "automatic" },
  test: {
    // Renderer component tests are .tsx and opt in with // @vitest-environment jsdom.
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    // openDb() without a dbPath opens the user's own database. This path cannot
    // be created, so a test that forgets its dbPath fails instead.
    env: { JEVCODE_DB: "/dev/null/this-test-needs-a-dbPath" },
  },
});
