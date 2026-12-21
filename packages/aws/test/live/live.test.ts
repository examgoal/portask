// Deploys a throwaway stage to the AWS account you are signed in to, runs real tasks and deletes
// everything again. It costs less than a cent. Run it with `pnpm test:aws`, never as part of CI.

import path from "node:path"
import { CloudWatchLogsClient, DeleteLogGroupCommand } from "@aws-sdk/client-cloudwatch-logs"
import {
  GetDurableExecutionHistoryCommand,
  LambdaClient,
  ListDurableExecutionsByFunctionCommand,
} from "@aws-sdk/client-lambda"
import { createClient, isTask, NotFoundError, type RunHandle } from "portask"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createClients, planDeploy, planDestroy } from "../../src/deploy/index.ts"
import { aws, listRuns } from "../../src/index.ts"
import { functionName } from "../../src/naming.ts"
import * as tasks from "./tasks.ts"

const target = { app: "portask-live", stage: `t${Date.now().toString(36)}` }
const client = createClient<typeof tasks>(aws(target))
const lambda = new LambdaClient({})

const plan = async (environment: Record<string, string> = {}) =>
  planDeploy({
    target,
    root: path.join(import.meta.dirname, "../.."),
    tasks: Object.entries(tasks).flatMap(([exportName, task]) =>
      isTask(task) ? [{ file: path.join(import.meta.dirname, "tasks.ts"), exportName, task }] : [],
    ),
    environment,
    defaults: { logRetentionDays: 1 },
    clients: await createClients(),
  })

async function until<T>(look: () => Promise<T | undefined>): Promise<T> {
  while (true) {
    const found = await look()
    if (found !== undefined) return found
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
}

/** What Lambda recorded for a run. */
async function history(run: RunHandle) {
  const FunctionName = functionName(target, run.taskId)
  const DurableExecutionName = run.id.split("/")[1]!
  const DurableExecutionArn = await until(async () => {
    const { DurableExecutions } = await lambda.send(
      new ListDurableExecutionsByFunctionCommand({ FunctionName, DurableExecutionName }),
    )
    return DurableExecutions?.[0]?.DurableExecutionArn
  })
  const { Events = [] } = await lambda.send(
    new GetDurableExecutionHistoryCommand({ DurableExecutionArn, IncludeExecutionData: true }),
  )
  return Events
}

beforeAll(async () => {
  await (await plan()).apply()
})

afterAll(async () => {
  await (await planDestroy({ target, clients: await createClients() })).apply()
  const logs = new CloudWatchLogsClient({})
  for (const task of Object.values(tasks).filter(isTask)) {
    await logs.send(new DeleteLogGroupCommand({ logGroupName: `/aws/lambda/${functionName(target, task.id)}` }))
  }
})

describe.concurrent("on a real account", () => {
  it("runs every kind of operation", async () => {
    const run = await client.runs.wait(await client.trigger("everything", { n: 5 }), { timeout: "2m" })
    expect(run).toMatchObject({
      status: "completed",
      output: { attempts: 2, at: expect.any(Date), doubled: 10, text: "text", sums: [6, 7, 8] },
    })
  })

  it("starts one run for a repeated idempotency key", async () => {
    const [first, second] = [
      await client.trigger("child", { n: 1 }, { idempotencyKey: "once" }),
      await client.trigger("child", { n: 1 }, { idempotencyKey: "once" }),
    ]
    expect(second.id).toBe(first.id)
    expect(await client.runs.wait(first, { timeout: "1m" })).toMatchObject({ output: 2 })
  })

  it("continues when an event is answered, once", async () => {
    const run = await client.trigger("ask")
    const token = await until(
      async () =>
        (await history(run)).find((event) => event.CallbackStartedDetails)?.CallbackStartedDetails?.CallbackId,
    )
    await client.events.complete(tasks.answer, token, { ok: true })
    expect(await client.runs.wait(run, { timeout: "1m" })).toMatchObject({ output: { ok: true } })
    await expect(client.events.complete(tasks.answer, token, { ok: true })).rejects.toThrow(NotFoundError)
  })

  it("cancels a run", async () => {
    const run = await client.trigger("sleeper")
    await client.runs.cancel(run)
    expect(await client.runs.wait(run, { timeout: "1m" })).toMatchObject({ status: "cancelled" })
  })

  it("records a failure with a very long message, and calls onFailure", async () => {
    const run = await client.runs.wait(await client.trigger("fails"), { timeout: "1m" })
    expect(run).toMatchObject({
      status: "failed",
      error: { name: "StepFailedError", cause: { name: "NonRetryableError", code: "too_long" } },
    })
    const events = await history(run)
    expect(events.find(({ Name, EventType }) => Name === "$on-failure" && EventType === "StepSucceeded")).toBeDefined()
  })

  it("fails a step just before its function has to stop", async () => {
    const run = await client.runs.wait(await client.trigger("stuck"), { timeout: "1m" })
    expect(run).toMatchObject({ status: "completed", output: "StepTimeoutError" })
  })

  it("runs on a schedule", async () => {
    const run = await until(async () => {
      const [run] = await listRuns(target, "every-minute", 1)
      return run?.status === "completed" ? run : undefined
    })
    const { output } = (await client.runs.get(run.id)) as { output?: Date }
    expect(output?.getUTCSeconds()).toBe(0)
  })
})

it("changes nothing when nothing changed, and everything when a variable did", async () => {
  expect(new Set((await plan()).changes.map(({ action }) => action))).toEqual(new Set(["keep"]))
  const next = await plan({ ADDED: "1" })
  expect(next.changes.filter(({ kind }) => kind === "task").map(({ action }) => action)).not.toContain("keep")
  await next.apply()
  expect(await client.runs.wait(await client.trigger("child", { n: 4 }), { timeout: "1m" })).toMatchObject({
    output: 8,
  })
})
