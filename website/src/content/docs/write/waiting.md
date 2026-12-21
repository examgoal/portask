---
title: Sleeps and events
description: Pause a task for a time, or until something happens outside it.
---

No compute runs while a task waits.

## Sleep

```ts
await ctx.sleep("trial", "14d")
await ctx.sleepUntil("launch", new Date("2027-01-01T09:00:00Z"))
```

Durations are a number and a unit: `ms`, `s`, `m`, `h`, `d` or `w`. On AWS a sleep takes whole seconds and at least one.
A date that has passed continues at once.

The whole run, waits included, has to fit in the task's `maxDuration`, which is 30 days unless you change it.

## Events

An event lets a task wait for something outside, such as a person's answer or a webhook.

```ts title="src/tasks/onboarding.ts"
import { event, task } from "portask"
import { z } from "zod"

export const approval = event({ id: "approval", schema: z.object({ ok: z.boolean() }) })

export const onboard = task({
  id: "onboard-user",
  input: z.object({ managerId: z.string() }),
  run: async ({ managerId }, ctx) => {
    const { ok } = await ctx.waitForEvent("manager", approval, {
      timeout: "7d",
      notify: (token) => slack.askManager(managerId, token),
    })
    return { ok }
  },
})
```

`notify` hands out a **token** that identifies this one wait. It runs like a step, with retries. Whoever has the token
completes the event:

```ts
await client.events.complete("approval", token, { ok: true })
await client.events.fail(token, "The manager left the company")
```

The payload is checked against the event's schema. If nobody answers in time, the wait throws an
[`EventTimeoutError`](/portask/write/errors/), which you can catch.

:::caution
Anyone who has a token and can reach your endpoint can complete the event. Put it in links and callbacks the way you would
a password reset token, and check who is answering when it matters.
:::

## Handle a late or repeated answer

A token works once. Completing it again, or after the timeout, throws a `NotFoundError`. A handler for clicks or webhooks
should expect that:

```ts
import { NotFoundError } from "portask"

export async function answer(token: string, ok: boolean) {
  try {
    await client.events.complete("approval", token, { ok })
    return "Thanks!"
  } catch (error) {
    if (error instanceof NotFoundError) return "This was already answered, or it has expired."
    throw error
  }
}
```

[Human approval](/portask/recipes/approval/) is a complete example.
