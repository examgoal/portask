import { LocalDurableTestRunner, WaitingOperationStatus } from "@aws/durable-execution-sdk-js-testing"
import type { SerializedError } from "portask/adapter"
import { type ConformanceOutcome, type ConformanceRequest, conformanceCases } from "portask/conformance"
import { afterAll, beforeAll, describe, it } from "vitest"
import { ALIAS, functionName } from "../src/naming.ts"
import { toErrorObject } from "../src/runtime/errors.ts"
import { createHandler } from "../src/runtime/index.ts"

const target = { app: "test", stage: "dev" }
const options = { ...target, transport: { start: async () => ({ runId: "started" }) } }

async function execute({ task, tasks, payload, events }: ConformanceRequest): Promise<ConformanceOutcome> {
  const runner = new LocalDurableTestRunner({ handlerFunction: createHandler(task, options) })
  for (const other of tasks) {
    runner.registerDurableFunction(`${functionName(target, other.id)}:${ALIAS}`, createHandler(other, options))
  }
  const running = runner.run({ payload })
  const [answer] = Object.values(events)
  if (answer) {
    const wait = runner.getOperation("wait")
    await wait.waitForData(WaitingOperationStatus.STARTED)
    if (wait.isWaitForCallback()) await wait.waitForData(WaitingOperationStatus.SUBMITTED)
    if ("payload" in answer) await wait.sendCallbackSuccess(JSON.stringify(answer.payload))
    else await wait.sendCallbackFailure(toErrorObject(answer.error))
  }
  const result = await running
  if (result.getStatus() === "SUCCEEDED") return { status: "completed", output: result.getResult() }
  const { errorData, errorType, errorMessage } = result.getError()
  const error: SerializedError = errorData
    ? JSON.parse(errorData)
    : { name: errorType ?? "", message: errorMessage ?? "" }
  return { status: "failed", error }
}

// The same scenarios as the local engine, on AWS's own SDK and its simulated Lambda service.
describe("Lambda durable functions", () => {
  beforeAll(() => LocalDurableTestRunner.setupTestEnvironment({ skipTime: true }))
  afterAll(() => LocalDurableTestRunner.teardownTestEnvironment())
  for (const testCase of conformanceCases) it(testCase.name, () => testCase.run(execute), 5_000)
})
