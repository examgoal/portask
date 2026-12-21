---
name: portask-tasks
description: Write, change, trigger and test durable background tasks with portask, a TypeScript library. Use when code imports "portask" or "portask/testing", when a project has a portask.config.ts, or when the user wants a background job, a scheduled job, a workflow with waits or approvals, or retries in such a project. Covers the replay rules that ordinary TypeScript habits break. For HTTP endpoints, queues, topics and other functions without steps, use portask-functions.
license: MIT
---

# Writing portask tasks

A portask task is a TypeScript function that can sleep for days and survive crashes. It works by **replay**: each time a run
resumes, the function runs again from the top, and every `ctx` call that has already finished returns its recorded result.
Most mistakes come from forgetting this.

Short work that can simply start again from the beginning doesn't need a task. Make it a function, as the `portask-functions`
skill describes.

## Look first

- `portask.config.ts` has the app's name and the globs of its task files (default `src/tasks/**/*.ts`).
- Read one or two existing tasks and follow their style, schema library and file layout.
- If the project has no portask yet: `npm install portask @portask/aws`, `npm install -D @portask/cli`, then
  `npx portask init`. It adds an example task, `src/tasks/hello.ts`, that you can delete.
- Imports in the examples have no file extension. If the project uses `module: nodenext`, write `./email.js`.

## The rules

1. **Side effects go in `ctx.step`.** Anything outside runs again on every replay.
2. **So does everything that can change**: the clock, random values, `process.env`, reads from a database or an API. Use
   `ctx.now()` and `ctx.uuid()` for the simple cases.
3. **Return data from a step.** Never assign an outer variable inside one. On replay the function doesn't run, so the
   variable stays empty.
4. **Await each `ctx` call before the next.** For parallel work use `ctx.all` or `ctx.map`. `Promise.all` over `ctx` calls
   throws a `TaskUsageError`. Inside a single step, `Promise.all` is fine.
5. **In a branch, use the `ctx` that the branch is given**, and don't use `ctx` inside a step.
6. **A step can run more than once.** Make it repeatable: upsert, or pass on the step's `idempotencyKey`.
7. **Return plain data**: objects, arrays, primitives, `Date`, `Map`, `Set`, `bigint`, `Uint8Array`, `Buffer`. No class
   instances, no functions, at most 1 MB. Return IDs instead of large data.
8. **Never return a secret** from a step or pass one as input. Both are recorded. Read it inside the step that uses it.
9. **Never change the `id`** of a task that is deployed. That makes a new task.
10. **Add up the waits.** A whole run has to fit in the task's `maxDuration`, sleeps and event timeouts included. The default
    is 30 days, so a task that waits longer needs its own, up to `"366d"`.

```ts
// Wrong: inserts again on every replay, and `user` is undefined after the sleep
let user: User | undefined
await db.orders.insert(order)
await ctx.step("load", async () => {
  user = await db.users.get(id)
})
await ctx.sleep("wait", "1d")
```

```ts
// Right
await ctx.step("save order", () => db.orders.insert(order))
const user = await ctx.step("load user", () => db.users.get(id))
await ctx.sleep("wait", "1d")
```

## A task

```ts title="src/tasks/onboarding.ts"
import { event, EventTimeoutError, NonRetryableError, task } from "portask"
import { z } from "zod"
import { sendEmail } from "./email"

export const approval = event({ id: "approval", schema: z.object({ ok: z.boolean() }) })

export const onboard = task({
  id: "onboard-user",
  input: z.object({ userId: z.string() }),
  onFailure: ({ error, run }) => slack.post("#alerts", `${run.id} failed: ${error.message}`),
  run: async ({ userId }, ctx) => {
    const user = await ctx.step("load user", { timeout: "10s" }, async () => {
      const found = await db.users.get(userId)
      if (!found) throw new NonRetryableError(`There is no user ${userId}`) // no point in trying again
      return { id: found.id, name: found.name, email: found.email }
    })

    await ctx.sleep("cool off", "3d")

    const { ok } = await ctx
      .waitForEvent("manager", approval, { timeout: "7d", notify: (token) => slack.askManager(user, token) })
      .catch((error) => {
        if (error instanceof EventTimeoutError) return { ok: false }
        throw error
      })
    if (!ok) return { status: "rejected" as const }

    const [mail, crmId] = await ctx.all("welcome", [
      (ctx) => ctx.call(sendEmail, { to: user.email }),
      (ctx) => ctx.step("add to CRM", () => crm.add(user)),
    ])
    return { status: "onboarded" as const, mailId: mail.id, crmId }
  },
})
```

Export tasks and events by name. The type of the output is inferred, so return literal types with `as const`.

`notify` hands out a **token** for this one wait. Whatever sends the answer needs it, so put it in the link, button or
request that you send out, and let the handler pass it on. In `onFailure`, `input` is `undefined` if the input itself was
invalid.

## Choose the right call

| You want to                         | Use                                                            |
| ----------------------------------- | -------------------------------------------------------------- |
| do work, with retries               | `ctx.step(name, options?, fn)`                                 |
| pause                               | `ctx.sleep(name, "3d")`, `ctx.sleepUntil(name, date)`          |
| wait for a person or a webhook      | `ctx.waitForEvent(name, event, { timeout, notify })`           |
| run another task and use its output | `ctx.call(otherTask, input)`                                   |
| run another task and move on        | `ctx.start(otherTask, input)`                                  |
| do different things at once         | `ctx.all(name, [(ctx) => …, (ctx) => …])`                      |
| do the same for many items          | `ctx.map(name, items, (item, ctx) => …, { concurrency: 10 })`  |
| run on a schedule                   | `schedule: { cron: "0 9 * * 1-5", timezone: "Europe/Berlin" }` |
| start later                         | a task that begins with `ctx.sleep`                            |
| tell subscribers, or fill a queue   | `ctx.publish(topic, message)`, `ctx.send(queue, message)`. Not inside a step |
| log                                 | `ctx.log.info(message, data)`                                  |

Retries: 3 attempts by default, starting 1 second apart and doubling. Set `retry: { maxAttempts, initialDelay }` on the task
or a step, or `retry: false`. Throw `NonRetryableError` to give up, and `RetryAfterError(message, { retryAfter: "30s" })` to
choose the delay.

Keep one side effect per step. For thousands of items, handle a batch per step, because each step is recorded and a run can
have 30,000 operations.

[references/api.md](references/api.md) has every option, the client and the error classes. Read it when you need more than
this.

## Start it from the app

```ts title="src/app.ts"
import { aws } from "@portask/aws"
import { createClient, devServer } from "portask"
import type * as tasks from "./tasks" // `import type`, so that no task code is bundled into the app

export const client = createClient<typeof tasks>(
  process.env.NODE_ENV === "production" ? aws({ app: "shop", stage: "prod" }) : devServer(),
)

const run = await client.trigger("onboard-user", { userId: "u1" }, { idempotencyKey: "u1" })
```

Pass an `idempotencyKey` whenever the caller can retry, such as in a webhook handler. In a web request, return `run.id`
instead of waiting for the run.

The handler that answers an event gets the token back. Expect a `NotFoundError`, because it may be answered twice or too
late:

```ts title="src/confirm.ts"
import { NotFoundError } from "portask"
import { client } from "./app"

export async function confirm(token: string, ok: boolean): Promise<boolean> {
  try {
    await client.events.complete("approval", token, { ok })
    return true
  } catch (error) {
    if (error instanceof NotFoundError) return false
    throw error
  }
}
```

## Test it

Write a test for each task: the normal path, a step that keeps failing, and an event that nobody answers. Sleeps, retry
delays and event timeouts take no real time.

```ts title="test/onboarding.test.ts"
import { createTestRunner } from "portask/testing"
import { expect, it } from "vitest"
import { approval, onboard } from "../src/tasks/onboarding"
import { sendEmail } from "../src/tasks/email"

it("onboards an approved user", async () => {
  const t = createTestRunner()
  t.mockStep("load user", () => ({ id: "u1", name: "Ada", email: "ada@example.com" }))
  t.mockStep("add to CRM", () => "crm-1")
  t.onEvent(approval, () => ({ ok: true }))
  t.mockTask(sendEmail, () => ({ id: "mail-1" }))

  const run = await t.run(onboard, { userId: "u1" })

  expect(run.unwrap()).toEqual({ status: "onboarded", mailId: "mail-1", crmId: "crm-1" })
})
```

Steps that you don't mock run for real, so mock everything that reaches out. `notify` and `onFailure` run for real too and
have no step name to mock: replace the module or the `fetch` that they use, for example with `vi.mock` or `vi.stubGlobal`.
To test code that uses the client, mock your own module that creates it.

## Before you say it is done

1. Type-check the project. A step result that can't be stored is a type error. Fix it by returning plain fields, not with a
   cast.
2. Run the tests.
3. If `npx portask dev` is running, try the task: `npx portask trigger <task> '<json>' --wait --json`. Start `portask dev` in
   the background if you need it. It doesn't exit by itself.
4. Read your diff once more against the rules above, looking only at code **outside** `ctx` calls.

Deploying is a separate step that changes the user's AWS account. Don't do it unless they ask. The `portask-aws` skill covers
it.

## Common errors

| Error                                                | Fix                                                                                                                                                         |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TaskUsageError: … was called while … was running`   | A missing `await`, or `Promise.all`. Use `ctx.all`                                                                                                          |
| `NonDeterminismError`                                | Something outside a step changed between replays. Move it into a step. In `portask dev` it also happens when the code changed during a run: start a new run |
| `SerializationError: … has a … instance`             | Return plain fields                                                                                                                                         |
| A type error that says "This result can't be stored" | The same, found earlier                                                                                                                                     |
| A variable is `undefined` after a sleep              | It was assigned inside a step. Return it instead                                                                                                            |
| `The run took longer than its maxDuration` | Sleeps and event timeouts count. Raise `maxDuration` |
| `string` is not assignable to `AnyTask` or `AnyEvent`, in client code | The ID is wrong, or the `typeof tasks` import is broken. Look for an earlier error in the files it exports |

Documentation for language models: <https://examgoal.github.io/portask/llms.txt>
