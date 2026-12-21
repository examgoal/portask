import { describe, expect, it, vi } from "vitest"
import { z } from "zod"
import type { AnyFunction } from "../../src/index.ts"
import { createClient, fn, NonRetryableError, queue, RetryAfterError, subscribe, task, topic } from "../../src/index.ts"
import { type FunctionCall, LocalRuntime, VirtualClock } from "../../src/local/index.ts"
import { createTestRunner } from "../../src/testing/index.ts"

const paid = topic({ id: "paid", schema: z.object({ orderId: z.string(), at: z.date() }) })
const message = { orderId: "o1", at: new Date("2026-01-01") }

function setup(functions: AnyFunction[], options: { tasks?: any[]; topics?: any[] } = {}) {
  const clock = new VirtualClock(0)
  const calls: FunctionCall[] = []
  const runtime = new LocalRuntime({
    tasks: options.tasks ?? [],
    functions,
    topics: options.topics ?? [],
    clock,
    random: () => 1,
    onCall: (call) => {
      if (call.status !== "running") calls.push(structuredClone(call))
    },
  })
  const settle = async () => {
    // Lets retries of messages, which nothing waits for, start and end.
    await new Promise((resolve) => setImmediate(resolve))
    await runtime.functions.idle()
    await new Promise((resolve) => setImmediate(resolve))
  }
  const finish = async () => {
    do await settle()
    while (clock.advance())
  }
  return { runtime, client: createClient(runtime), clock, calls, finish, settle }
}

describe("topics", () => {
  it("delivers a message to every subscriber with its types intact", async () => {
    const seen: unknown[] = []
    const one = subscribe({ id: "one", topic: paid, run: (value) => void seen.push(["one", value]) })
    const two = subscribe({ id: "two", topic: paid, run: (value) => void seen.push(["two", value]) })
    const { client, finish } = setup([one, two])
    await client.publish(paid, message)
    await finish()
    expect(seen).toEqual([
      ["one", message],
      ["two", message],
    ])
  })

  it("tries a failing subscriber three times, like Lambda, without troubling the others", async () => {
    const good = vi.fn()
    const flaky = subscribe({
      id: "flaky",
      topic: paid,
      run: () => {
        throw new Error("down")
      },
    })
    const { client, finish, calls, clock } = setup([flaky, subscribe({ id: "good", topic: paid, run: good })])
    await client.publish(paid, message)
    await finish()
    expect(calls.filter((call) => call.functionId === "flaky").map(({ attempt, status }) => [attempt, status])).toEqual(
      [
        [1, "retrying"],
        [2, "retrying"],
        [3, "failed"],
      ],
    )
    expect(clock.now()).toBe(180_000)
    expect(good).toHaveBeenCalledTimes(1)
  })

  it("doesn't try again when that is no use, like the Lambda handler", async () => {
    const hopeless = subscribe({
      id: "hopeless",
      topic: paid,
      run: () => {
        throw new NonRetryableError("gone")
      },
    })
    const { client, finish, calls } = setup([hopeless])
    await client.publish(paid, message)
    await finish()
    expect(calls.map(({ status, attempt }) => [status, attempt])).toEqual([["failed", 1]])
    expect(await createTestRunner().deliver(hopeless, message)).toMatchObject({ status: "failed" })
  })

  it("checks a message before it is published, and knows topics without subscribers", async () => {
    const { client } = setup([], { topics: [paid] })
    await expect(client.publish(paid, { orderId: 1 } as never)).rejects.toThrow('Invalid message for topic "paid"')
    await client.publish(paid, message)
    await expect(client.publish("other" as never, {} as never)).rejects.toThrow('There is no topic "other"')
  })
})

describe("queues", () => {
  it("retries with backoff until the attempts run out", async () => {
    const attempts: number[] = []
    const jobs = queue({
      id: "jobs",
      schema: z.object({ n: z.number() }),
      retry: { maxAttempts: 3, initialDelay: "10s", backoff: 3 },
      run: (_, ctx) => {
        attempts.push(ctx.attempt)
        throw new Error("no")
      },
    })
    const { client, finish, clock, calls } = setup([jobs])
    await client.send(jobs, { n: 1 })
    await finish()
    expect(attempts).toEqual([1, 2, 3])
    expect(clock.now()).toBe(40_000)
    expect(calls.map((call) => call.status)).toEqual(["retrying", "retrying", "failed"])
  })

  it("gives up at once on a NonRetryableError and on a message that doesn't fit the schema", async () => {
    const run = vi.fn(() => {
      throw new NonRetryableError("never")
    })
    const jobs = queue({ id: "jobs", schema: z.object({ n: z.number() }), run })
    const { client, finish, calls } = setup([jobs])
    await client.send(jobs, { n: 1 })
    await client.send("jobs" as never, { n: "1" } as never)
    await finish()
    expect(run).toHaveBeenCalledTimes(1)
    expect(calls.map((call) => [call.status, call.error?.name])).toEqual([
      ["failed", "NonRetryableError"],
      ["failed", "ValidationError"],
    ])
  })

  it("holds a message back and never runs more than its concurrency allows", async () => {
    let running = 0
    let most = 0
    const jobs = queue({
      id: "jobs",
      schema: z.number(),
      batchSize: 2,
      concurrency: 2,
      run: async () => {
        most = Math.max(most, ++running)
        await new Promise((resolve) => setImmediate(resolve))
        running--
      },
    })
    const { client, finish, calls, clock } = setup([jobs])
    await client.send(jobs, 0, { delay: "2s" })
    expect(calls).toEqual([])
    await finish()
    expect(calls).toHaveLength(1)
    for (let n = 1; n < 10; n++) await client.send(jobs, n)
    await finish()
    expect(calls).toHaveLength(10)
    expect(most).toBe(4)
    expect(clock.now()).toBe(2_000)
    await expect(client.send(jobs, 1, { delay: "16m" })).rejects.toThrow("at most")
  })

  it("checks its options", () => {
    const make = (options: object) => () => queue({ id: "q", schema: z.number(), run: () => {}, ...options })
    expect(make({ batchSize: 11 })).toThrow("batchSize")
    expect(make({ concurrency: 1 })).toThrow("concurrency")
    expect(make({ retry: { maxAttempts: 0 } })).toThrow("maxAttempts")
  })
})

describe("fn", () => {
  it("is called from a client and brings its result and errors back", async () => {
    const add = fn({
      id: "add",
      input: z.object({ a: z.number(), b: z.number().default(1) }),
      run: ({ a, b }) => {
        if (a < 0) throw new NonRetryableError("negative")
        return { sum: a + b, at: new Date(5) }
      },
    })
    const { client } = setup([add])
    expect(await client.call(add, { a: 2 })).toEqual({ sum: 3, at: new Date(5) })
    await expect(client.call(add, { a: -1 })).rejects.toMatchObject({ name: "NonRetryableError", message: "negative" })
    await expect(client.call("add" as never, { a: "x" } as never)).rejects.toThrow('Invalid input for function "add"')
    await expect(client.call("nope" as never)).rejects.toThrow('There is no function "nope"')
  })

  it("takes the input of its schedule", async () => {
    const seen: unknown[] = []
    const report = fn({
      id: "report",
      input: z.object({ day: z.string() }),
      schedule: { cron: "0 9 * * *", input: ({ scheduledAt }) => ({ day: scheduledAt.toISOString().slice(0, 10) }) },
      run: ({ day }, ctx) => void seen.push(day, ctx.scheduledAt),
    })
    const { runtime } = setup([report])
    const scheduledAt = "2026-03-01T09:00:00.000Z"
    await runtime.call({ functionId: "report", payload: { portask: 1, scheduledAt } })
    expect(seen).toEqual(["2026-03-01", new Date(scheduledAt)])
    expect(() => fn({ id: "a", schedule: { cron: "61 * * * *" as string }, run: () => {} })).toThrow("invalid minute")
  })

  it("can't have both a trigger and an input", () => {
    const on = { platform: "aws", type: "s3", read: (event: unknown) => [event] }
    expect(() => fn({ id: "a", on, input: z.string(), run: () => {} } as never)).toThrow('has "on"')
  })
})

describe("functions and tasks together", () => {
  const jobs = queue({ id: "jobs", schema: z.number(), run: () => {} })
  const work = task({ id: "work", input: z.object({ n: z.number() }), run: async ({ n }) => n })

  it("lets functions start tasks, publish and send", async () => {
    const enter = fn({
      id: "enter",
      run: async (_, ctx) => {
        const run = await ctx.start(work, { n: 1 }, { idempotencyKey: "k" })
        const again = await ctx.start(work, { n: 1 }, { idempotencyKey: "k" })
        await ctx.publish(paid, message)
        await ctx.send(jobs, 4)
        return run.id === again.id
      },
    })
    const { client, calls, finish } = setup([enter, jobs, subscribe({ id: "sub", topic: paid, run: () => {} })], {
      tasks: [work],
    })
    expect(await client.call(enter)).toBe(true)
    await finish()
    expect(calls.map((call) => call.functionId).sort()).toEqual(["enter", "jobs", "sub"])
  })

  it("records what a task publishes and sends, so a replay doesn't repeat it", async () => {
    const order = task({
      id: "order",
      run: async (_, ctx) => {
        await ctx.publish(paid, message)
        await ctx.send(jobs, 1, { delay: "1m" })
        await ctx.sleep("wait", "1h")
        await ctx.send(jobs, 2)
      },
    })
    const t = createTestRunner()
    const run = await t.run(order)
    expect(run.status).toBe("completed")
    expect(t.outbox).toEqual({
      started: [],
      published: [{ topic: "paid", message }],
      sent: [
        { queue: "jobs", message: 1, delaySeconds: 60 },
        { queue: "jobs", message: 2 },
      ],
    })
  })
})

describe("test runner", () => {
  it("delivers a message once and says what happens to it", async () => {
    const t = createTestRunner()
    const jobs = queue({
      id: "jobs",
      schema: z.object({ wait: z.boolean() }),
      run: async ({ wait }, ctx) => {
        if (wait) throw new RetryAfterError("busy", { retryAfter: "30s" })
        await ctx.start(task({ id: "t", run: async () => 1 }))
      },
    })
    expect(await t.deliver(jobs, { wait: false })).toEqual({ status: "completed" })
    expect(t.outbox.started).toEqual([{ task: "t", input: undefined }])
    expect(await t.deliver(jobs, { wait: true })).toMatchObject({ status: "retrying", retryInMs: 30_000 })
    expect(await t.deliver(jobs, { wait: true }, { attempt: 5 })).toMatchObject({ status: "failed" })

    const sub = subscribe({
      id: "sub",
      topic: paid,
      run: ({ at }) => {
        expect(at).toBeInstanceOf(Date)
        throw new Error("no")
      },
    })
    expect(await t.deliver(sub, message)).toMatchObject({ status: "retrying", error: { message: "no" } })
    expect(await t.deliver(sub, message, { attempt: 3 })).toMatchObject({ status: "failed" })
  })
})
