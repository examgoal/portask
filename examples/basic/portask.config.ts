import type {} from "@portask/aws" // types the "aws" settings
import { defineConfig } from "portask"

export default defineConfig({
  app: "shop",
  tasks: ["src/tasks/**/*.ts"],
  functions: ["src/functions/**/*.ts"],
  platform: { aws: { memory: 512 } },
})
