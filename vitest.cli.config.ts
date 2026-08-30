import { defineConfig } from "vitest/config"

// The CLI tests exercise the real Node process: they mock global fetch,
// capture process.stdout/stderr, assert exit codes, and (for the process-level
// smoke checks) spawn the actual `node --import tsx/esm src/cli.ts` entry
// point. The Cloudflare Workers pool configured in vitest.config.ts cannot run
// them, so they live in this separate Node-pool project.
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/cli.test.ts", "tests/cli-errors.test.ts"],
    testTimeout: 30_000,
  },
})
