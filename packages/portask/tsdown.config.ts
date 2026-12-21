import { defineConfig } from "tsdown"

export default defineConfig({
  entry: {
    index: "src/index.ts",
    adapter: "src/adapter/index.ts",
    local: "src/local/index.ts",
    testing: "src/testing/index.ts",
    conformance: "src/conformance/index.ts",
  },
  platform: "node",
  target: "node22",
  dts: true,
  sourcemap: true,
})
