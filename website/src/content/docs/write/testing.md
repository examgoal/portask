---
title: Test tasks
description: Test week-long tasks in milliseconds, with a virtual clock and typed mocks.
---

`portask/testing` runs a task in memory with a virtual clock. Sleeps, retry delays and event timeouts pass instantly, and the
task is replayed as it is in production. It works with any test framework. [Functions](/portask/functions/testing/) are tested with the same runner.

```ts title="test/onboarding.test.ts"
import { createTestRunner } from "portask/testing"
import { expect, it } from "vitest"
import { approval, onboard, sendEmail } from "../src/tasks/onboarding"

it("welcomes an approved user", async () => {
  const t = createTestRunner()
  t.mockStep("load user", () => ({ id: "u1", email: "ada@example.com" }))
  t.onEvent(approval, () => ({ ok: true }))
  t.mockTask(sendEmail, () => ({ id: "mail-1" }))

  const run = await t.run(onboard, { userId: "u1" })

  expect(run.unwrap()).toEqual({ status: "onboarded", mailId: "mail-1" })
})
```

```ts title="src/tasks/onboarding.ts" collapse={1-30}
import { event, task } from "portask"
import { z } from "zod"

export const approval = event({ id: "approval", schema: z.object({ ok: z.boolean() }) })

export const sendEmail = task({
  id: "send-email",
  input: z.object({ to: z.email() }),
  run: async ({ to }, ctx) => ctx.step("send", async () => ({ id: await mailer.send(to) })),
})

export const onboard = task({
  id: "onboard-user",
  input: z.object({ userId: z.string() }),
  run: async ({ userId }, ctx) => {
    const user = await ctx.step("load user", () => db.users.get(userId))
    await ctx.sleep("cool off", "3d")
    const { ok } = await ctx.waitForEvent("manager", approval, { timeout: "7d" })
    if (!ok) return { status: "rejected" as const }
    const mail = await ctx.call(sendEmail, { to: user.email })
    return { status: "onboarded" as const, mailId: mail.id }
  },
})
```

## Mocks

| Method               | What it does                                                          |
| -------------------- | --------------------------------------------------------------------- |
| `mockStep(name, fn)` | Replaces the function of every step with this name                    |
| `mockTask(task, fn)` | Replaces a task that is called or started. Its input is still checked |
| `onEvent(event, fn)` | Answers each wait for the event. Without it, the wait times out       |

Steps that you don't mock run for real. So do `notify` and `onFailure`, which have no name to mock. Replace what they call
instead:

```ts
import { createTestRunner } from "portask/testing"
import { expect, it, vi } from "vitest"
import { importOrders } from "../src/tasks/import"

it("alerts someone when the import fails", async () => {
  const fetch = vi.fn(async () => new Response())
  vi.stubGlobal("fetch", fetch)
  const t = createTestRunner().mockStep("import", () => {
    throw new Error("The shop is down")
  })

  const run = await t.run(importOrders)

  expect(run.status).toBe("failed")
  expect(fetch).toHaveBeenCalledTimes(1)
})
```

```ts title="src/tasks/import.ts"
import { task } from "portask"

export const importOrders = task({
  id: "import-orders",
  onFailure: async ({ error }) => {
    await fetch("https://hooks.example.com/alerts", { method: "POST", body: error.message })
  },
  run: async (_, ctx) => ctx.step("import", () => syncShop("main")),
})
```

To test code that triggers tasks, mock your own module that creates the client.

## What a run tells you

- `status`, `output` and `error`, like a run from the client
- `unwrap()` returns the output, or throws the run's error
- `operations` lists what the task did, with the number of attempts
- `logs` holds the lines from `ctx.log`
- `elapsedMs` is how long the run would have taken in real time

## Test the unhappy paths

They are where durable code goes wrong, and here they cost nothing to run.

```ts
import { createTestRunner } from "portask/testing"
import { expect, it } from "vitest"
import { onboard } from "../src/tasks/onboarding"

it("gives up when the database stays down", async () => {
  const t = createTestRunner()
  t.mockStep("load user", () => {
    throw new Error("connection refused")
  })

  const run = await t.run(onboard, { userId: "u1" })

  expect(run.status).toBe("failed")
  expect(run.operations.find(({ name }) => name === "load user")?.attempts).toBe(3)
})

it("times out when nobody answers", async () => {
  const t = createTestRunner()
  t.mockStep("load user", () => ({ id: "u1", email: "ada@example.com" }))

  const run = await t.run(onboard, { userId: "u1" })

  expect(run.status).toBe("failed")
  expect(run.elapsedMs).toBe(10 * 24 * 60 * 60 * 1000) // 3 days of sleep and 7 of waiting
})
```

## Time

`createTestRunner({ now })` sets when the virtual clock starts. `ctx.now()` follows it. Code inside a step still sees the
real time, so pass a date in instead of calling `Date.now()` there.
