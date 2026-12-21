import type { DurableContext } from "@aws/durable-execution-sdk-js"
import { task } from "portask"
import { runTask } from "portask/adapter"
import { expect, it } from "vitest"
import { LambdaEngine } from "../src/runtime/engine.ts"

/** Just enough of the SDK's context to run steps once, in a function that has `left` milliseconds to go. */
function run(slow: number, left: number, timeout: number): Promise<unknown> {
  const started = Date.now()
  const log = { debug() {}, info() {}, warn() {}, error() {} }
  const context = {
    logger: log,
    lambdaContext: { getRemainingTimeInMillis: () => left - (Date.now() - started) },
    step: (_name: string, fn: (attempt: unknown) => Promise<unknown>) =>
      fn({ attempt: 1, signal: new AbortController().signal, logger: log }),
  } as unknown as DurableContext
  const job = task({
    id: "job",
    run: async (_, ctx) => ctx.step("slow", () => new Promise<string>((resolve) => setTimeout(resolve, slow, "done"))),
  })
  const engine = new LambdaEngine(context, (id) => id, timeout)
  return runTask(job, {
    engine,
    runId: "r",
    payload: undefined,
    start: async () => ({ runId: "" }),
    publish: async () => {},
    send: async () => {},
  })
}

it("fails a step that would never fit into its function's time limit", async () => {
  await expect(run(1_000, 200, 200)).rejects.toMatchObject({
    message: expect.stringContaining("Raise platform.aws.timeout of the task, or split the step."),
  })
})

it("leaves a step that started late to Lambda, which runs it again with the full time", async () => {
  expect(await run(150, 90, 200)).toBe("done")
})
