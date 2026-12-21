import { type } from "arktype"
import * as v from "valibot"
import { describe, expectTypeOf, it } from "vitest"
import { z } from "zod"
import {
  type ClientTransport,
  createClient,
  type EventToken,
  event,
  type RunHandle,
  type TaskContext,
  type TaskInput,
  type TaskOutput,
  task,
  unchecked,
} from "../src/index.ts"

const sendEmail = task({
  id: "send-email",
  input: z.object({ to: z.string(), retries: z.number().default(3) }),
  run: async ({ to, retries }, ctx) => {
    expectTypeOf(to).toBeString()
    expectTypeOf(retries).toBeNumber()
    return await ctx.step("send", () => ({ id: `mail-${to}`, sentAt: new Date() }))
  },
})
const ping = task({ id: "ping", run: async () => "pong" as const })
const approval = event({ id: "approval", schema: z.object({ ok: z.boolean() }) })
const tasks = { sendEmail, ping, approval, helper: () => 1, LIMIT: 5 }

declare const transport: ClientTransport
declare const ctx: TaskContext
const client = createClient<typeof tasks>(transport)

describe("task", () => {
  it("infers input before and after parsing, output and literal id", () => {
    expectTypeOf(sendEmail.id).toEqualTypeOf<"send-email">()
    expectTypeOf<TaskInput<typeof sendEmail>>().toEqualTypeOf<{ to: string; retries?: number | undefined }>()
    expectTypeOf<TaskOutput<typeof sendEmail>>().toEqualTypeOf<{ id: string; sentAt: Date }>()
    expectTypeOf<TaskInput<typeof ping>>().toEqualTypeOf<void>()
  })

  it("accepts any Standard Schema library", () => {
    const valibot = task({ id: "v", input: v.object({ n: v.number() }), run: async ({ n }) => n })
    const arktype = task({ id: "a", input: type({ n: "number" }), run: async ({ n }) => n })
    const plain = task({ id: "u", input: unchecked<{ n: number }>(), run: async ({ n }) => n })
    expectTypeOf<TaskInput<typeof valibot>>().toEqualTypeOf<{ n: number }>()
    expectTypeOf<TaskInput<typeof arktype>>().toEqualTypeOf<{ n: number }>()
    expectTypeOf<TaskInput<typeof plain>>().toEqualTypeOf<{ n: number }>()
  })

  it("rejects outputs that can't be stored", () => {
    // @ts-expect-error a function can't be stored
    task({ id: "bad", run: async () => ({ fn: () => 1 }) })
    class Model {
      constructor(readonly id: string) {}
      save() {}
    }
    // @ts-expect-error a class instance with methods can't be stored
    task({ id: "bad", run: async () => new Model("1") })
  })

  it("checks schedules", () => {
    task({ id: "a", schedule: { cron: "0 9 * * 1-5", timezone: "Europe/Berlin" }, run: async () => {} })
    task({
      id: "b",
      input: z.object({ day: z.date() }),
      schedule: { cron: "0 0 * * *", input: ({ scheduledAt }) => ({ day: scheduledAt }) },
      run: async () => {},
    })
    // @ts-expect-error four fields
    task({ id: "c", schedule: { cron: "0 9 * *" }, run: async () => {} })
    // @ts-expect-error six fields
    task({ id: "c", schedule: { cron: "0 0 9 * * *" }, run: async () => {} })
    // @ts-expect-error the task needs input, so the schedule must give one
    task({ id: "d", input: z.object({ n: z.number() }), schedule: { cron: "0 9 * * *" }, run: async () => {} })
    task({
      id: "e",
      input: z.object({ n: z.number() }),
      // @ts-expect-error wrong input type
      schedule: { cron: "0 9 * * *", input: { n: "1" } },
      run: async () => {},
    })
  })
})

describe("ctx", () => {
  it("types steps, including the callback's argument", () => {
    expectTypeOf(ctx.step("a", () => 1)).resolves.toBeNumber()
    expectTypeOf(ctx.step("a", async () => new Map([["k", 1n]]))).resolves.toEqualTypeOf<Map<string, bigint>>()
    expectTypeOf(
      ctx.step("a", { timeout: "5s", retry: { maxAttempts: 2 } }, async ({ attempt, signal, idempotencyKey }) => {
        expectTypeOf(attempt).toBeNumber()
        expectTypeOf(signal).toEqualTypeOf<AbortSignal>()
        return idempotencyKey
      }),
    ).resolves.toBeString()
    ctx.step("void", async () => {})
    // @ts-expect-error a function can't be stored
    ctx.step("a", () => ({ fn: () => 1 }))
    // @ts-expect-error a symbol can't be stored
    ctx.step("a", () => Symbol("x"))
  })

  it("checks durations", () => {
    const hours = 4
    ctx.sleep("a", "3d")
    ctx.sleep("a", `${hours}h`)
    // @ts-expect-error no such unit
    ctx.sleep("a", "3 days")
    // @ts-expect-error a bare number has no unit
    ctx.sleep("a", 3000)
  })

  it("types child tasks", () => {
    expectTypeOf(ctx.call(sendEmail, { to: "a" })).resolves.toEqualTypeOf<{ id: string; sentAt: Date }>()
    expectTypeOf(ctx.call(ping)).resolves.toEqualTypeOf<"pong">()
    expectTypeOf(ctx.start(ping)).resolves.toEqualTypeOf<RunHandle<"ping", "pong">>()
    // @ts-expect-error missing input
    ctx.call(sendEmail)
    // @ts-expect-error wrong input
    ctx.call(sendEmail, { to: 1 })
  })

  it("types events", () => {
    expectTypeOf(ctx.waitForEvent("a", approval, { timeout: "1d" })).resolves.toEqualTypeOf<{ ok: boolean }>()
    ctx.waitForEvent("a", approval, {
      timeout: "1d",
      notify: (token) => expectTypeOf(token).toEqualTypeOf<EventToken>(),
    })
    // @ts-expect-error a timeout is required
    ctx.waitForEvent("a", approval, {})
  })

  it("types branches as a tuple and map as an array", () => {
    expectTypeOf(
      ctx.all("a", [(c) => c.call(ping), (c) => c.step("n", () => 1), async () => true]),
    ).resolves.toEqualTypeOf<["pong", number, boolean]>()
    expectTypeOf(
      ctx.map("m", ["a", "b"], async (item, c, index) => {
        expectTypeOf(item).toBeString()
        expectTypeOf(index).toBeNumber()
        return c.step("len", () => item.length)
      }),
    ).resolves.toEqualTypeOf<number[]>()
  })
})

describe("client", () => {
  it("types triggers by id and by task", () => {
    expectTypeOf(client.trigger("send-email", { to: "a" })).resolves.toEqualTypeOf<
      RunHandle<"send-email", { id: string; sentAt: Date }>
    >()
    expectTypeOf(client.trigger(ping)).resolves.toEqualTypeOf<RunHandle<"ping", "pong">>()
    client.trigger("ping")
    client.trigger("ping", undefined, { idempotencyKey: "k" })
    // @ts-expect-error unknown task
    client.trigger("send-emial", { to: "a" })
    // @ts-expect-error events are not tasks
    client.trigger("approval", { ok: true })
    // @ts-expect-error wrong input
    client.trigger("send-email", { to: 1 })
    // @ts-expect-error missing input
    client.trigger("send-email")
  })

  it("exposes output only on completed runs", async () => {
    const run = await client.runs.get(await client.trigger("send-email", { to: "a" }))
    // @ts-expect-error status not checked
    run.output
    if (run.status === "completed") expectTypeOf(run.output).toEqualTypeOf<{ id: string; sentAt: Date }>()
    else if (run.status !== "running") expectTypeOf(run.error).toEqualTypeOf<Error>()
  })

  it("types event payloads", () => {
    client.events.complete("approval", "token", { ok: true })
    client.events.complete(approval, "token", { ok: true })
    // @ts-expect-error wrong payload
    client.events.complete("approval", "token", { ok: "yes" })
    // @ts-expect-error tasks are not events
    client.events.complete("ping", "token", undefined)
  })
})

describe("results that can be stored", () => {
  type Tree = { value: string; children: Tree[] }
  type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

  it("may refer to themselves", () => {
    task({
      id: "recursive",
      run: async (_, ctx) => {
        const tree = await ctx.step("tree", () => ({ value: "a", children: [] }) as Tree)
        expectTypeOf(tree).toEqualTypeOf<Tree>()
        const json = await ctx.step("json", () => null as JsonValue)
        expectTypeOf(json).toEqualTypeOf<JsonValue>()
        return { tree, json }
      },
    })
  })

  it("may be a Buffer", () => {
    task({ id: "buffer", run: async (_, ctx) => ctx.step("read", () => Buffer.from("a")) })
  })
})

describe("onFailure", () => {
  it("knows the input, which is missing if it was invalid", () => {
    task({
      id: "failing",
      input: z.object({ a: z.number().default(1) }),
      onFailure: ({ error, input, run }) => {
        expectTypeOf(error).toEqualTypeOf<Error>()
        expectTypeOf(input).toEqualTypeOf<{ a: number } | undefined>()
        expectTypeOf(run.id).toEqualTypeOf<string>()
      },
      run: async ({ a }) => a,
    })
  })
})
