// Deploys a throwaway stage to the AWS account you are signed in to, runs real tasks and deletes
// everything again. It costs less than a cent. Run it with `pnpm test:aws`, never as part of CI.

import path from "node:path"
import { CloudWatchLogsClient, DeleteLogGroupCommand } from "@aws-sdk/client-cloudwatch-logs"
import {
  GetDurableExecutionHistoryCommand,
  LambdaClient,
  ListDurableExecutionsByFunctionCommand,
} from "@aws-sdk/client-lambda"
import { createClient, isFunction, isTask, isTopic, NotFoundError, type RunHandle } from "portask"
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
    functions: Object.entries(tasks).flatMap(([exportName, fn]) =>
      isFunction(fn) ? [{ file: path.join(import.meta.dirname, "tasks.ts"), exportName, fn }] : [],
    ),
    topics: Object.values(tasks).flatMap((item) => (isTopic(item) ? [item] : [])),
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

let url: string
beforeAll(async () => {
  const first = await plan()
  await first.apply()
  url = first.url!
})

afterAll(async () => {
  await (await planDestroy({ target, clients: await createClients() })).apply()
  const logs = new CloudWatchLogsClient({})
  for (const definition of Object.values(tasks)) {
    if (!isTask(definition) && !isFunction(definition)) continue
    const logGroupName = `/aws/lambda/${functionName(target, definition.id)}`
    await logs.send(new DeleteLogGroupCommand({ logGroupName })).catch((error) => {
      // The deploy stopped before it made this one.
      if (error.name !== "ResourceNotFoundException") throw error
    })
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

  it("answers HTTP requests", async () => {
    const response = await fetch(`${url}/echo/a%20b?tag=1&tag=2`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "x=1; y=2" },
      body: '{"n":1}',
    })
    expect(await response.json()).toEqual({
      params: { name: "a b" },
      query: { tag: ["1", "2"] },
      body: { n: 1 },
      url: "/echo/a%20b",
    })
    expect(response.headers.get("set-cookie")).toBe("a=1")
    expect(response.headers.get("x-cookie")).toBe("x=1; y=2")
    expect((await fetch(`${url}/echo/a`, { method: "POST", body: "{}" })).status).toBe(400)
    expect((await fetch(`${url}/nope`)).status).toBe(404)
  })

  it("calls a function", async () => {
    expect(await client.call("add", { a: 1 })).toEqual({ sum: 2, at: new Date(0) })
  })

  it("delivers a message through a topic and a queue, and tries it again", async () => {
    await client.publish("news", { n: 21 })
    const run = await until(async () => {
      const runs = await listRuns(target, "child", 20)
      for (const { id } of runs) {
        const run = (await client.runs.get(id)) as { output?: number }
        if (run.output === 42) return run
      }
      return undefined
    })
    expect(run.output).toBe(42)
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
