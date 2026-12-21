import { defineConfig } from "tsdown"

export default defineConfig({
  entry: { index: "src/index.ts", runtime: "src/runtime/index.ts", deploy: "src/deploy/index.ts" },
  platform: "node",
  target: "node22",
  dts: true,
  sourcemap: true,
})
