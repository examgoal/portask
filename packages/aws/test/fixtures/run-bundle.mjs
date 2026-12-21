// Runs a deployed bundle in plain Node against AWS's local simulator. Usage: node run-bundle.mjs <file URL>
// A file rather than `node -e`, because the simulator's worker thread inherits Node's flags.
import { LocalDurableTestRunner } from "@aws/durable-execution-sdk-js-testing"

const { handler } = await import(process.argv[2])
await LocalDurableTestRunner.setupTestEnvironment({ skipTime: true })
const result = await new LocalDurableTestRunner({ handlerFunction: handler }).run({ payload: { portask: 1 } })
console.log(JSON.stringify([result.getStatus(), result.getResult()]))
await LocalDurableTestRunner.teardownTestEnvironment()
