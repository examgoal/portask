import { defineConfig } from "vitest/config"

export default defineConfig({
  resolve: { conditions: ["@portask/source"] },
  ssr: { resolve: { conditions: ["@portask/source", "node", "import", "default"] } },
  test: { typecheck: { enabled: true, tsconfig: "./tsconfig.json" } },
})
