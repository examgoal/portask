import { describe, expect, it } from "vitest"
import { z } from "zod"
import { event, task } from "../src/index.ts"
import { createTestRunner } from "../src/testing/index.ts"

const approval = event({ id: "approval", schema: z.object({ ok: z.boolean() }) })
const sendEmail = task({
  id: "send-email",
  input: z.object({ to: z.string() }),
  run: async (): Promise<{ id: string }> => {
    throw new Error("must be mocked")
  },
})
const onboard = task({
  id: "onboard",
  input: z.object({ userId: z.string() }),
  run: async ({ userId }, ctx) => {
    const started = await ctx.now()
    const user = await ctx.step("load", (): { email: string } => {
      throw new Error("must be mocked")
    })
    await ctx.sleep("cool-off", "3d")
    const { ok } = await ctx.waitForEvent("manager", approval, { timeout: "7d" })
    const mail = await ctx.call(sendEmail, { to: user.email })
    ctx.log.info("done", { userId })
    return { ok, mailId: mail.id, started }
  },
})

const mocked = () =>
  createTestRunner({ now: new Date("2026-01-01") })
    .mockStep("load", () => ({ email: "a@b.c" }))
    .mockTask(sendEmail, ({ to }) => ({ id: `mail-${to}` }))

describe("createTestRunner", () => {
  it("runs days of waiting at once, with typed mocks", async () => {
    const run = await mocked()
      .onEvent(approval, () => ({ ok: true }))
      .run(onboard, { userId: "u1" })
    expect(run.unwrap()).toEqual({ ok: true, mailId: "mail-a@b.c", started: new Date("2026-01-01") })
    expect(run.elapsedMs).toBe(3 * 86_400_000)
    expect(run.operations.map(({ name, type }) => [name, type])).toEqual([
      ["$now", "step"],
      ["load", "step"],
      ["cool-off", "sleep"],
      ["manager", "event"],
      ["send-email", "call"],
    ])
    expect(run.logs).toEqual([{ level: "info", message: "done", data: { userId: "u1" } }])
  })

  it("lets unanswered events time out", async () => {
    const run = await mocked().run(onboard, { userId: "u1" })
    expect(run).toMatchObject({ status: "failed", error: { name: "EventTimeoutError" }, elapsedMs: 10 * 86_400_000 })
    expect(() => run.unwrap()).toThrow('Timed out waiting for event "approval"')
  })

  it("reports attempts of retried steps", async () => {
    const flaky = task({
      id: "flaky",
      run: async (_, ctx) =>
        ctx.step("work", ({ attempt }) => {
          if (attempt < 3) throw new Error("again")
        }),
    })
    const run = await createTestRunner().run(flaky)
    expect(run.operations).toEqual([{ id: "work", name: "work", type: "step", status: "completed", attempts: 3 }])
  })
})
