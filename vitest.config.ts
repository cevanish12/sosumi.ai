import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config"
import { defaultExclude } from "vitest/config"

export default defineWorkersConfig({
  test: {
    // CLI process tests (tests/cli*.test.ts) run in a plain Node pool via
    // vitest.cli.config.ts; they spawn real processes and mock global fetch,
    // which the Workers runtime cannot support.
    exclude: [...defaultExclude, "tests/cli.test.ts", "tests/cli-errors.test.ts"],
    poolOptions: {
      workers: {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            // The published RFC 9421 Appendix B.1.4 `test-key-ed25519` vector,
            // used for Web Bot Auth signing tests.
            // It is a well-known test key (its public half is the example in
            // Cloudflare's own Web Bot Auth docs), so it does not trip secret
            // scanners.
            WEB_BOT_AUTH_KEY:
              '{"kty":"OKP","crv":"Ed25519","x":"JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs","d":"n4Ni-HpISpVObnQMW0wOhCKROaIKqKtW_2ZYb2p9KcU"}',
          },
        },
      },
    },
    // Handle CommonJS modules properly
    deps: {
      optimizer: {
        ssr: {
          exclude: ["ajv", "@modelcontextprotocol/sdk"],
        },
      },
    },
  },
})
