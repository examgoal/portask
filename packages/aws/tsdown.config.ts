import { defineConfig } from "tsdown"

export default defineConfig({
  entry: {
    index: "src/index.ts",
    events: "src/events.ts",
    runtime: "src/runtime/index.ts",
    "runtime-functions": "src/runtime/functions.ts",
    deploy: "src/deploy/index.ts",
  },
  platform: "node",
  target: "node22",
  dts: true,
  sourcemap: true,
})
