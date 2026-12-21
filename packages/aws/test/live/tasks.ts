import { event, fn, http, NonRetryableError, queue, type StepFailedError, subscribe, task, topic } from "portask"
import { z } from "zod"

export const answer = event({ id: "answer", schema: z.object({ ok: z.boolean() }) })

export const child = task({
  id: "child",
  input: z.object({ n: z.number() }),
  run: async ({ n }, ctx) => ctx.step("double", () => n * 2),
})

/** Touches every operation once. */
export const everything = task({
  id: "everything",
  input: z.object({ n: z.number(), at: z.date().default(() => new Date()) }),
  run: async ({ n, at }, ctx) => {
    const attempts = await ctx.step("flaky", { retry: { initialDelay: "1s" } }, ({ attempt }) => {
      if (attempt === 1) throw new Error("the first attempt fails")
      return attempt
    })
    await ctx.sleep("wait", "2s")
    const [doubled, bytes] = await ctx.all("both", [
      (ctx) => ctx.call(child, { n }),
      (ctx) => ctx.step("bytes", () => Buffer.from("text")),
    ])
    const sums = await ctx.map("sums", [1, 2, 3], (item, ctx) => ctx.step("add", () => item + n))
    return { attempts, at, doubled, text: bytes.toString("utf8"), sums, id: await ctx.uuid() }
  },
})

export const ask = task({
  id: "ask",
  run: async (_, ctx) => ctx.waitForEvent("wait", answer, { timeout: "10m" }),
})

export const sleeper = task({ id: "sleeper", run: async (_, ctx) => ctx.sleep("long", "1h") })

export const fails = task({
  id: "fails",
  retry: false,
  onFailure: ({ error, log }) => log.error("It failed", { error: error.message }),
  run: async (_, ctx) =>
    ctx.step("fail", () => {
      throw Object.assign(new NonRetryableError(`too long: ${"x".repeat(900_000)}`), { code: "too_long" })
    }),
})

/** A step that can't finish before its function has to stop. */
export const stuck = task({
  id: "stuck",
  retry: false,
  platform: { aws: { timeout: 6 } },
  run: async (_, ctx) => {
    try {
      await ctx.step("slow", () => new Promise((resolve) => setTimeout(resolve, 60_000)))
      return "finished"
    } catch (error) {
      return (error as StepFailedError).cause.name
    }
  },
})

export const everyMinute = task({
  id: "every-minute",
  schedule: { cron: "* * * * *" },
  run: async (_, ctx) => ctx.run.scheduledAt,
})

export const echo = http({
  id: "echo",
  route: "POST /echo/{name}",
  body: z.object({ n: z.number() }),
  run: ({ params, query, body, request }) =>
    Response.json(
      { params, query, body, url: new URL(request.url).pathname },
      { headers: { "set-cookie": "a=1", "x-cookie": request.headers.get("cookie") ?? "" } },
    ),
})

export const add = fn({
  id: "add",
  input: z.object({ a: z.number() }),
  run: ({ a }) => ({ sum: a + 1, at: new Date(0) }),
})

// A message travels from the topic to the queue and ends as a run, which the test can look up.
export const news = topic({ id: "news", schema: z.object({ n: z.number() }) })
export const forward = subscribe({ id: "forward", topic: news, run: (message, ctx) => ctx.send(work, message) })
export const work = queue({
  id: "work",
  schema: z.object({ n: z.number() }),
  retry: { maxAttempts: 2, initialDelay: "1s" },
  run: async ({ n }, ctx) => {
    if (ctx.attempt === 1) throw new Error("the first delivery fails")
    await ctx.start(child, { n }, { idempotencyKey: `message-${n}` })
  },
})
