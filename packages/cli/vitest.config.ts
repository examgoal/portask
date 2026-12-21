import { defineConfig } from "vitest/config"
import { noAws } from "../../vitest.no-aws.ts"

// Tasks in the tests load the built `portask`, as they do in real projects, so the CLI under test
// has to use the same copy. Build `portask` and `@portask/aws` before running these tests.
export default defineConfig({ test: { env: noAws, testTimeout: 15_000 } })
