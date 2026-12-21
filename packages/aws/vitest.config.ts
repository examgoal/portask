import { defineConfig } from "vitest/config"
import { noAws } from "../../vitest.no-aws.ts"

export default defineConfig({
  resolve: { conditions: ["@portask/source"] },
  ssr: { resolve: { conditions: ["@portask/source", "node", "import", "default"] } },
  test: { env: noAws, exclude: ["**/node_modules/**", "test/live/**"] },
})
