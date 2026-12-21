import { defineConfig, task } from "portask"
import "../src/index.ts"

// Installing the adapter adds typed `aws` settings to tasks and to the config.
task({ id: "a", platform: { aws: { memory: 1024, timeout: 60 } }, run: async () => {} })
defineConfig({ app: "shop", platform: { aws: { architecture: "x86_64" } } })
// @ts-expect-error wrong type
task({ id: "a", platform: { aws: { memory: "1024" } }, run: async () => {} })
// @ts-expect-error unknown setting
task({ id: "a", platform: { aws: { memroy: 1024 } }, run: async () => {} })
// @ts-expect-error unknown platform
task({ id: "a", platform: { azure: {} }, run: async () => {} })
