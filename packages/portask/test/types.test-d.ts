import { type } from "arktype"
import * as v from "valibot"
import { describe, expectTypeOf, it } from "vitest"
import { z } from "zod"
import {
  type ClientTransport,
  createClient,
  type EventToken,
  event,
  fn,
  http,
  queue,
  type RunHandle,
  subscribe,
  type TaskContext,
  type TaskInput,
  type TaskOutput,
  type Trigger,
  task,
  topic,
  unchecked,
} from "../src/index.ts"
import { createTestRunner } from "../src/testing/index.ts"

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

const orderPaid = topic({ id: "order-paid", schema: z.object({ orderId: z.string(), at: z.coerce.date() }) })
const resize = queue({
  id: "resize",
  schema: z.object({ key: z.string(), width: z.number().default(100) }),
  run: ({ width }, ctx) => {
    expectTypeOf(width).toBeNumber()
    expectTypeOf(ctx.attempt).toBeNumber()
  },
})
const convert = fn({
  id: "convert",
  input: z.object({ html: z.string() }),
  run: async ({ html }, ctx) => {
    expectTypeOf(ctx.scheduledAt).toEqualTypeOf<Date | undefined>()
    return { text: html, at: new Date() }
  },
})
const now = fn({ id: "now", run: () => new Date() })

describe("http", () => {
  it("takes params from the route, and query and body from their schemas", () => {
    http({
      id: "a",
      route: "PUT /users/{user}/files/{path+}",
      query: z.object({ page: z.coerce.number() }),
      body: z.object({ name: z.string() }),
      run: ({ params, query, body, request }) => {
        expectTypeOf(params).toEqualTypeOf<{ user: string; path: string }>()
        expectTypeOf(query).toEqualTypeOf<{ page: number }>()
        expectTypeOf(body).toEqualTypeOf<{ name: string }>()
        expectTypeOf(request).toEqualTypeOf<Request>()
      },
    })
    http({
      id: "b",
      route: "GET /",
      run: ({ params, query, body }) => {
        expectTypeOf<keyof typeof params>().toBeNever()
        expectTypeOf(query.page).toEqualTypeOf<string | string[] | undefined>()
        expectTypeOf(body).toBeUndefined()
      },
    })
    // @ts-expect-error the route has no such parameter
    http({ id: "c", route: "GET /a/{id}", run: ({ params }) => params.name })
    // @ts-expect-error not a route
    http({ id: "d", route: "/a", run: () => {} })
    // @ts-expect-error not a method
    http({ id: "e", route: "FETCH /a", run: () => {} })
    http({
      id: "f",
      route: "/a" as string,
      run: ({ params }) => expectTypeOf(params.x).toEqualTypeOf<string | undefined>(),
    })
  })
})

describe("topics, queues and fn", () => {
  const all = { ...tasks, orderPaid, resize, convert, now }
  const typed = createClient<typeof all>(transport)

  it("types messages before and after parsing", () => {
    subscribe({
      id: "s",
      topic: orderPaid,
      run: (message) => expectTypeOf(message).toEqualTypeOf<{ orderId: string; at: Date }>(),
    })
    void typed.publish(orderPaid, { orderId: "1", at: new Date() })
    void typed.publish("order-paid", { orderId: "1", at: new Date() })
    void typed.send("resize", { key: "a" }, { delay: "5m" })
    void ctx.send(resize, { key: "a" })
    void ctx.publish(orderPaid, { orderId: "1", at: new Date() })
    // @ts-expect-error a topic isn't a queue
    void typed.send("order-paid", { orderId: "1", at: new Date() })
    // @ts-expect-error width is a number
    void typed.send(resize, { key: "a", width: "1" })
    // @ts-expect-error not a duration
    void typed.send(resize, { key: "a" }, { delay: "soon" })
  })

  it("types calls", () => {
    expectTypeOf(typed.call("convert", { html: "" })).resolves.toEqualTypeOf<{ text: string; at: Date }>()
    expectTypeOf(typed.call(now)).resolves.toEqualTypeOf<Date>()
    // @ts-expect-error a task is triggered, not called
    void typed.call("send-email", { to: "" })
    // @ts-expect-error input is missing
    void typed.call(convert)
    // @ts-expect-error a function can't be stored
    fn({ id: "bad", run: () => () => 1 })
    // @ts-expect-error not a cron expression
    fn({ id: "bad", schedule: { cron: "0 9 * *" }, run: () => {} })
    fn({
      id: "daily",
      input: z.object({ day: z.string() }),
      schedule: { cron: "0 9 * * *", input: { day: "" } },
      run: ({ day }) => day,
    })
  })

  it("types events of a trigger", () => {
    const on = { platform: "aws", type: "s3", read: () => [] } as Trigger<{ key: string }>
    fn({ id: "uploaded", on, run: ({ key }) => expectTypeOf(key).toBeString() })
  })

  it("types the test runner", () => {
    const t = createTestRunner()
    const get = http({ id: "g", route: "GET /a/{id}", run: () => {} })
    const post = http({ id: "p", route: "POST /a", body: z.object({ n: z.number() }), run: () => {} })
    const root = http({ id: "r", route: "GET /", run: () => {} })
    void (() => [
      t.request(get, { params: { id: "1" } }),
      t.request(post, { body: { n: 1 } }),
      t.request(root),
      t.request(get, new Request("http://x/a/1")),
      // @ts-expect-error the parameter is missing
      t.request(get),
      // @ts-expect-error n is a number
      t.request(post, { body: { n: "1" } }),
      t.deliver(resize, { key: "a" }),
      // @ts-expect-error key is missing
      t.deliver(resize, {}),
    ])
  })
})
