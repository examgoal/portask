import type { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda"
import { createClient, event, IdempotencyConflictError, NotFoundError, task, unchecked } from "portask"
import { describe, expect, it } from "vitest"
import { aws, listRuns } from "../src/index.ts"
import { executionName, functionName, shorten } from "../src/naming.ts"
import { toErrorObject } from "../src/runtime/errors.ts"

type Call = { name: string; input: any }

/** A Lambda client that answers each command with a function, and records the calls. */
function fakeLambda(answers: Record<string, (input: any) => unknown>) {
  const calls: Call[] = []
  const lambda = {
    async send(command: InvokeCommand) {
      const name = command.constructor.name.replace("Command", "")
      calls.push({ name, input: command.input })
      return answers[name]!(command.input)
    },
  } as unknown as LambdaClient
  return { lambda, calls }
}

const failWith = (name: string) => () => {
  throw Object.assign(new Error(name), { name })
}

const target = { app: "shop", stage: "prod" }
const add = task({ id: "add", input: unchecked<{ a: number; b: number }>(), run: async ({ a, b }) => a + b })
const ARN = "arn:aws:lambda:eu-west-1:1:function:shop_prod_add:3/durable-execution/abc/123"

describe("aws client", () => {
  it("starts a run on the live alias, asynchronously and with a findable name", async () => {
    const { lambda, calls } = fakeLambda({ Invoke: () => ({ StatusCode: 202 }) })
    const run = await createClient(aws({ ...target, lambda })).trigger(add, { a: 1, b: 2 })
    const { input } = calls[0]!
    expect(input).toMatchObject({ FunctionName: "shop_prod_add", Qualifier: "live", InvocationType: "Event" })
    expect(run.id).toBe(`add/${input.DurableExecutionName}`)
    expect(JSON.parse(Buffer.from(input.Payload).toString())).toEqual({ portask: 1, input: { a: 1, b: 2 } })
  })

  it("sends identical bytes for equal inputs, so a repeated key is recognised", async () => {
    const { lambda, calls } = fakeLambda({ Invoke: () => ({}) })
    const client = createClient(aws({ ...target, lambda }))
    const first = await client.trigger(add, { a: 1, b: 2 }, { idempotencyKey: "k" })
    const second = await client.trigger(add, { b: 2, a: 1 }, { idempotencyKey: "k" })
    expect(second.id).toBe(first.id)
    expect(calls[1]!.input.Payload).toEqual(calls[0]!.input.Payload)
  })

  it("finds the ARN by name once, then reuses it", async () => {
    const { lambda, calls } = fakeLambda({
      ListDurableExecutionsByFunction: () => ({ DurableExecutions: [{ DurableExecutionArn: ARN }] }),
      GetDurableExecution: () => ({
        Status: "SUCCEEDED",
        StartTimestamp: new Date(1),
        EndTimestamp: new Date(2),
        Result: "3",
      }),
    })
    const client = createClient(aws({ ...target, lambda }))
    expect(await client.runs.get("add/abc")).toEqual({
      id: "add/abc",
      taskId: "add",
      status: "completed",
      startedAt: new Date(1),
      endedAt: new Date(2),
      output: 3,
    })
    await client.runs.get("add/abc")
    expect(calls.map((call) => call.name)).toEqual([
      "ListDurableExecutionsByFunction",
      "GetDurableExecution",
      "GetDurableExecution",
    ])
  })

  it("reports a run as running until Lambda's lookups know it", async () => {
    let visible = false
    const { lambda, calls } = fakeLambda({
      Invoke: () => ({ DurableExecutionArn: ARN }),
      GetDurableExecution: () =>
        visible
          ? { Status: "SUCCEEDED", StartTimestamp: new Date(1), Result: "3" }
          : failWith("ResourceNotFoundException")(),
    })
    const client = createClient(aws({ ...target, lambda }))
    const run = await client.trigger(add, { a: 1, b: 2 })
    expect(await client.runs.get(run)).toMatchObject({ status: "running", startedAt: expect.any(Date) })
    visible = true
    expect(await client.runs.get(run)).toMatchObject({ status: "completed", output: 3, startedAt: new Date(1) })
    // Once seen, a run that is missing has been deleted.
    visible = false
    await expect(client.runs.get(run)).rejects.toThrow(NotFoundError)
    expect(calls.some(({ name }) => name === "ListDurableExecutionsByFunction")).toBe(false)
  })

  it("waits a moment for runs that another process just started", async () => {
    let looks = 0
    const { lambda } = fakeLambda({
      ListDurableExecutionsByFunction: () => ({ DurableExecutions: ++looks < 3 ? [] : [{ DurableExecutionArn: ARN }] }),
      GetDurableExecution: () => ({ Status: "RUNNING", StartTimestamp: new Date(1) }),
      StopDurableExecution: () => (++looks < 6 ? failWith("ResourceNotFoundException")() : {}),
    })
    const client = createClient(aws({ ...target, lambda }))
    expect(await client.runs.get("add/abc")).toMatchObject({ status: "running" })
    await client.runs.cancel("add/abc")
    expect(looks).toBe(6)
  })

  it("lists the newest runs of a task", async () => {
    const { lambda, calls } = fakeLambda({
      ListDurableExecutionsByFunction: () => ({
        DurableExecutions: [{ DurableExecutionName: "b", Status: "STOPPED", StartTimestamp: new Date(2) }],
      }),
    })
    expect(await listRuns({ ...target, lambda }, "add", 5)).toEqual([
      { id: "add/b", taskId: "add", status: "cancelled", startedAt: new Date(2) },
    ])
    // On AWS, `ReverseOrder` means oldest first.
    expect(calls[0]!.input).toEqual({ FunctionName: "shop_prod_add", MaxItems: 5 })
  })

  it("notices a reused key, which Lambda accepts without a word", async () => {
    let first: string | undefined
    const { lambda } = fakeLambda({
      Invoke: ({ Payload }) => {
        first ??= Buffer.from(Payload).toString()
        return { DurableExecutionArn: ARN }
      },
      GetDurableExecution: () => ({ Status: "RUNNING", StartTimestamp: new Date(1), InputPayload: first }),
    })
    const client = createClient(aws({ ...target, lambda }))
    const run = await client.trigger(add, { a: 1, b: 2 }, { idempotencyKey: "k" })
    expect(await client.trigger(add, { b: 2, a: 1 }, { idempotencyKey: "k" })).toEqual(run)
    await expect(client.trigger(add, { a: 1, b: 3 }, { idempotencyKey: "k" })).rejects.toThrow(IdempotencyConflictError)
  })

  it("rebuilds a failed run's error, whoever wrote it", async () => {
    const errors = [
      toErrorObject({ name: "CardDeclined", message: "no funds", cause: { name: "Error", message: "bank" } }),
      { ErrorType: "Runtime.ExitError", ErrorMessage: "exited" },
    ]
    const { lambda } = fakeLambda({
      ListDurableExecutionsByFunction: () => ({ DurableExecutions: [{ DurableExecutionArn: ARN }] }),
      GetDurableExecution: () => ({ Status: "FAILED", StartTimestamp: new Date(1), Error: errors.shift() }),
    })
    const client = createClient(aws({ ...target, lambda }))
    expect(await client.runs.get("add/abc")).toMatchObject({
      status: "failed",
      error: { name: "CardDeclined", message: "no funds", cause: { message: "bank" } },
    })
    expect(await client.runs.get("add/abc")).toMatchObject({ error: { name: "Runtime.ExitError", message: "exited" } })
  })

  it("says when an event was already answered or came too late", async () => {
    const { lambda } = fakeLambda({ SendDurableExecutionCallbackSuccess: failWith("CallbackTimeoutException") })
    const answer = event({ id: "e", schema: unchecked<number>() })
    const answered = createClient(aws({ ...target, lambda })).events.complete(answer, "t", 1)
    await expect(answered).rejects.toThrow(NotFoundError)
    await expect(answered).rejects.toThrow("no longer waiting")
  })

  it("translates Lambda's errors", async () => {
    const { lambda } = fakeLambda({
      Invoke: failWith("DurableExecutionAlreadyStartedException"),
      ListDurableExecutionsByFunction: () => ({ DurableExecutions: [] }),
      SendDurableExecutionCallbackSuccess: failWith("ResourceNotFoundException"),
    })
    const client = createClient(aws({ ...target, lambda }))
    await expect(client.trigger(add, { a: 1, b: 2 }, { idempotencyKey: "k" })).rejects.toThrow(IdempotencyConflictError)
    await expect(client.runs.get("add/abc")).rejects.toThrow(NotFoundError)
    await expect(client.events.complete(event({ id: "e", schema: unchecked<number>() }), "t", 1)).rejects.toThrow(
      NotFoundError,
    )
    await expect(client.runs.get("nonsense")).rejects.toThrow('"nonsense" is not a run id')
    const missing = createClient(
      aws({ ...target, lambda: fakeLambda({ Invoke: failWith("ResourceNotFoundException") }).lambda }),
    )
    await expect(missing.trigger(add, { a: 1, b: 2 })).rejects.toThrow('Task "add" is not deployed to shop/prod')
  })
})

describe("names", () => {
  it("stay within Lambda's limits and never collide between targets", () => {
    const long = functionName({ app: "a".repeat(30), stage: "s".repeat(16) }, "t".repeat(64))
    expect(long).toHaveLength(64)
    expect(shorten("x".repeat(80), 64)).not.toBe(shorten(`${"x".repeat(79)}y`, 64))
    expect(functionName({ app: "a-b", stage: "c" }, "t")).not.toBe(functionName({ app: "a", stage: "b-c" }, "t"))
    expect(executionName(target, "add", "any key: ünïcode / spaces")).toMatch(/^[a-zA-Z0-9-_]{1,64}$/)
    expect(executionName(target, "add", "k")).not.toBe(executionName({ ...target, stage: "dev" }, "add", "k"))
  })
})
