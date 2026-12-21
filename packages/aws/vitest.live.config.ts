import { defineConfig } from "vitest/config"

/** Runs against the AWS account you are signed in to. See test/live/live.test.ts. */
export default defineConfig({
  resolve: { conditions: ["@portask/source"] },
  ssr: { resolve: { conditions: ["@portask/source", "node", "import", "default"] } },
  test: { include: ["test/live/*.test.ts"], testTimeout: 180_000, hookTimeout: 300_000 },
})
