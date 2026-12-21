import { defineConfig } from "tsdown"

export default defineConfig({
  entry: { bin: "src/bin.ts" },
  platform: "node",
  target: "node22",
  dts: false,
  sourcemap: true,
})
