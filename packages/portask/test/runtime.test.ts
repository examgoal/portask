import { describe, expect, it, vi } from "vitest"
import { z } from "zod"
import {
  createClient,
  event,
  IdempotencyConflictError,
  NotFoundError,
  type StepInfo,
  task,
  ValidationError,
} from "../src/index.ts"
import { LocalRuntime, type LocalRuntimeOptions, MemoryStore, VirtualClock } from "../src/local/index.ts"

const approval = event({ id: "approval", schema: z.object({ ok: z.boolean() }) })

function setup(options: Pick<LocalRuntimeOptions, "tasks"> & Partial<LocalRuntimeOptions>) {
  const store = options.store ?? new MemoryStore()
  const clock = new VirtualClock(0)
  const runtime = new LocalRuntime({ clock, ...options, store })
  return { store, clock, runtime, client: createClient(runtime) }
}

describe("LocalRuntime", () => {
  it("continues a sleeping run after a restart, without repeating steps", async () => {
    const work = vi.fn(() => "done")
    const nap = task({
      id: "nap",
      run: async (_, ctx) => {
        const result = await ctx.step("work", work)
        await ctx.sleep("wait", "1h")
        return result
      },
    })
    const first = setup({ tasks: [nap] })
    const handle = await first.client.trigger(nap)
    await first.runtime.idle()
    first.runtime.close()

    const second = setup({ tasks: [nap], store: first.store })
    expect(second.runtime.resume()).toBe(1)
    await second.runtime.idle()
    second.clock.advance()
    await second.runtime.idle()
    expect(await second.client.runs.get(handle)).toMatchObject({ status: "completed", output: "done" })
    expect(work).toHaveBeenCalledOnce()
  })

  it("repeats a step that was cut off by a crash, with the same attempt number", async () => {
    const attempts: number[] = []
    let hang = true
    const job = task({
      id: "job",
      run: async (_, ctx) =>
        ctx.step("work", async ({ attempt }: StepInfo) => {
          attempts.push(attempt)
          if (hang) await new Promise(() => {})
          return "ok"
        }),
    })
    const first = setup({ tasks: [job] })
    const handle = await first.client.trigger(job)
    await vi.waitFor(() => expect(attempts).toHaveLength(1))
    first.runtime.close()

    hang = false
    const second = setup({ tasks: [job], store: first.store })
    second.runtime.resume()
    await second.runtime.idle()
    expect(await second.client.runs.get(handle)).toMatchObject({ status: "completed", output: "ok" })
    expect(attempts).toEqual([1, 1])
  })

  it("fails a run whose code changed under it", async () => {
    const before = task({
      id: "job",
      run: async (_, ctx) => {
        await ctx.step("a", () => 1)
        await ctx.sleep("wait", "1h")
      },
    })
    const after = task({
      id: "job",
      run: async (_, ctx) => {
        // The error must reach the run even though the task tries to swallow it.
        await ctx.step("b", () => 2).catch(() => {})
      },
    })
    const { runtime, client, clock } = setup({ tasks: [before] })
    const handle = await client.trigger("job" as never)
    await runtime.idle()
    runtime.setTasks([after])
    clock.advance()
    await runtime.idle()
    expect(await client.runs.get(handle)).toMatchObject({
      status: "failed",
      error: { name: "NonDeterminismError", message: expect.stringContaining('ran step "a" here before') },
    })
  })

  it("fails a run that leaves out recorded operations when it is replayed", async () => {
    let passes = 0
    const job = task({
      id: "job",
      run: async (_, ctx) => {
        await ctx.step("first", () => 1)
        // Depends on something that changes, so the second pass skips the sleep and what follows.
        if (++passes > 1) return "skipped"
        await ctx.sleep("wait", "1h")
        return "done"
      },
    })
    const { client, clock, runtime } = setup({ tasks: [job] })
    const run = await client.trigger(job)
    await runtime.idle()
    clock.advance()
    await runtime.idle()
    expect(await client.runs.get(run)).toMatchObject({
      status: "failed",
      error: { name: "NonDeterminismError", message: expect.stringContaining('ran sleep "wait" here before') },
    })
  })

  it("keeps an answer when the notify that delivered the token fails for good", async () => {
    let token = ""
    const ask = task({
      id: "ask",
      retry: false,
      run: async (_, ctx) =>
        ctx.waitForEvent("wait", approval, {
          timeout: "1h",
          notify: async (delivered) => {
            token = delivered
            await runtime.completeEvent(token, { ok: true })
            throw new Error("the connection closed after sending")
          },
        }),
    })
    const { client, runtime } = setup({ tasks: [ask] })
    const run = await client.trigger(ask)
    await runtime.idle()
    expect(await client.runs.get(run)).toMatchObject({ status: "completed", output: { ok: true } })
    await expect(client.events.complete(approval, token, { ok: true })).rejects.toThrow(NotFoundError)
  })

  it("refuses a step timeout that no timer can hold", async () => {
    const job = task({ id: "job", run: async (_, ctx) => ctx.step("slow", { timeout: "30d" }, () => 1) })
    const { client, runtime } = setup({ tasks: [job] })
    const run = await client.trigger(job)
    await runtime.idle()
    expect(await client.runs.get(run)).toMatchObject({ status: "failed", error: { name: "TaskUsageError" } })
  })

  it("returns the first run for a repeated idempotency key", async () => {
    const add = task({ id: "add", input: z.object({ n: z.number() }), run: async ({ n }) => n })
    const { client } = setup({ tasks: [add] })
    const first = await client.trigger(add, { n: 1 }, { idempotencyKey: "k" })
    expect(await client.trigger(add, { n: 1 }, { idempotencyKey: "k" })).toEqual(first)
    expect((await client.trigger(add, { n: 1 })).id).not.toBe(first.id)
    await expect(client.trigger(add, { n: 2 }, { idempotencyKey: "k" })).rejects.toThrow(IdempotencyConflictError)
  })

  it("cancels a run and aborts its step", async () => {
    let signal: AbortSignal | undefined
    const slow = task({
      id: "slow",
      run: async (_, ctx) =>
        ctx.step("work", async (info) => {
          signal = info.signal
          await new Promise(() => {})
        }),
    })
    const { client } = setup({ tasks: [slow] })
    const handle = await client.trigger(slow)
    await vi.waitFor(() => expect(signal).toBeDefined())
    await client.runs.cancel(handle)
    expect(signal!.aborted).toBe(true)
    expect(await client.runs.get(handle)).toMatchObject({ status: "cancelled" })
    await expect(client.runs.cancel(handle)).resolves.toBeUndefined()
  })

  it("times a run out at its maxDuration", async () => {
    const long = task({ id: "long", maxDuration: "1m", run: async (_, ctx) => ctx.sleep("wait", "1h") })
    const { client, runtime, clock } = setup({ tasks: [long] })
    const handle = await client.trigger(long)
    await runtime.idle()
    clock.advance()
    expect(await client.runs.get(handle)).toMatchObject({ status: "timed-out", endedAt: new Date(60_000) })
  })

  it("accepts an event once, and only while it is awaited", async () => {
    let token = ""
    const ask = task({
      id: "ask",
      run: async (_, ctx) =>
        ctx.waitForEvent("approval", approval, { timeout: "1d", notify: (value) => void (token = value) }),
    })
    const { client, runtime } = setup({ tasks: [ask] })
    const handle = await client.trigger(ask)
    await runtime.idle()
    await expect(client.events.complete(approval, token, { ok: "yes" } as never)).rejects.toThrow(ValidationError)
    await expect(client.events.complete(approval, "nope", { ok: true })).rejects.toThrow(NotFoundError)
    await client.events.complete(approval, token, { ok: true })
    await expect(client.events.complete(approval, token, { ok: false })).rejects.toThrow("no longer waiting")
    await runtime.idle()
    expect(await client.runs.get(handle)).toMatchObject({ status: "completed", output: { ok: true } })
  })

  it("keeps an event that arrives while its notify is waiting to be retried", async () => {
    let token = ""
    const ask = task({
      id: "ask",
      run: async (_, ctx) =>
        ctx.waitForEvent("approval", approval, {
          timeout: "1d",
          notify: (value) => {
            if (token) return
            token = value
            throw new Error("mail server down")
          },
        }),
    })
    const { client, runtime, clock } = setup({ tasks: [ask] })
    const handle = await client.trigger(ask)
    await runtime.idle()
    await client.events.complete(approval, token, { ok: true })
    await runtime.idle()
    clock.advance()
    await runtime.idle()
    expect(await client.runs.get(handle)).toMatchObject({ status: "completed", output: { ok: true } })
  })

  it("wakes one branch while another is still busy", async () => {
    let release = () => {}
    const order: string[] = []
    const both = task({
      id: "both",
      run: async (_, ctx) =>
        void (await ctx.all("both", [
          async (ctx) => {
            await ctx.sleep("wait", "1m")
            order.push("slept")
          },
          async (ctx) => {
            await ctx.step("busy", () => new Promise<void>((resolve) => (release = resolve)))
            order.push("worked")
          },
        ])),
    })
    const { client, runtime, clock } = setup({ tasks: [both] })
    const handle = await client.trigger(both)
    clock.advance()
    await vi.waitFor(() => expect(order).toEqual(["slept"]))
    release()
    await runtime.idle()
    expect(await client.runs.get(handle)).toMatchObject({ status: "completed" })
    expect(order).toEqual(["slept", "worked"])
  })

  it("writes each log line once, however often the run is replayed", async () => {
    const chatty = task({
      id: "chatty",
      run: async (_, ctx) => {
        ctx.log.info("start")
        await ctx.step("work", ({ log }) => log.warn("in step"))
        ctx.log.info("middle", { n: 1 })
        await ctx.sleep("wait", "1h")
        ctx.log.info("end")
      },
    })
    const { client, runtime, clock, store } = setup({ tasks: [chatty] })
    const { id } = await client.trigger(chatty)
    await runtime.idle()
    clock.advance()
    await runtime.idle()
    expect(store.getLogs(id).map(({ message, operationId }) => [message, operationId])).toEqual([
      ["start", undefined],
      ["in step", "work"],
      ["middle", undefined],
      ["end", undefined],
    ])
  })

  it("explains an unknown task", async () => {
    const { client } = setup({ tasks: [task({ id: "known", run: async () => {} })] })
    await expect(client.trigger("missing" as never)).rejects.toThrow('no task "missing". Known tasks: known')
  })
})
