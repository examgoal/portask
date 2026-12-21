import { defineConfig } from "vitest/config"
import { noAws } from "../../vitest.no-aws.ts"

export default defineConfig({
  resolve: { conditions: ["@portask/source"] },
  ssr: { resolve: { conditions: ["@portask/source", "node", "import", "default"] } },
  // The deploy tests build many real bundles, which takes a small CI machine a while.
  test: { env: noAws, testTimeout: 30_000, exclude: ["**/node_modules/**", "test/live/**"] },
})
