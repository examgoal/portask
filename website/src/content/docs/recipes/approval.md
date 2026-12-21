---
title: Ask a person to approve
description: Pause a task until someone clicks a button, with a reminder and a deadline.
sidebar:
  order: 1
---

A refund over a limit needs a manager's yes. The task asks, reminds after two days and gives up after a week.

```ts title="src/tasks/refund.ts"
import { event, EventTimeoutError, task } from "portask"
import { z } from "zod"
import { askManager } from "../lib/ask"

export const decision = event({
  id: "refund-decision",
  schema: z.object({ approved: z.boolean(), by: z.string() }),
})

export const refund = task({
  id: "refund",
  input: z.object({ orderId: z.string(), amount: z.number() }),
  run: async ({ orderId, amount }, ctx) => {
    let answer: { approved: boolean; by: string } | undefined
    for (const [attempt, timeout] of (["2d", "5d"] as const).entries()) {
      try {
        answer = await ctx.waitForEvent("manager", decision, {
          timeout,
          notify: (token) => askManager({ orderId, amount, token, reminder: attempt > 0 }),
        })
        break
      } catch (error) {
        if (!(error instanceof EventTimeoutError)) throw error
      }
    }
    if (!answer?.approved) return { status: "declined" as const }

    await ctx.step("pay back", ({ idempotencyKey }) =>
      payments.charge({ orderId, amount: -amount }, { idempotencyKey }),
    )
    return { status: "refunded" as const, by: answer.by }
  },
})
```

Each wait has its own token, so the link in the first message stops working once the reminder is out.

```ts title="src/lib/ask.ts"
interface Question {
  orderId: string
  amount: number
  token: string
  reminder: boolean
}

export async function askManager({ orderId, amount, token, reminder }: Question) {
  const link = `https://admin.example.com/refunds?token=${encodeURIComponent(token)}`
  await mailer.send("manager@example.com", `${reminder ? "Reminder: " : ""}Refund ${amount} for ${orderId}? ${link}`)
}
```

The page behind the link shows two buttons, which post to this handler:

```ts title="src/routes/decide.ts"
import { NotFoundError } from "portask"
import { client } from "../client"

export async function POST(request: Request): Promise<Response> {
  const { token, approved, by } = (await request.json()) as { token: string; approved: boolean; by: string }
  try {
    await client.events.complete("refund-decision", token, { approved, by })
    return new Response("Thanks!")
  } catch (error) {
    if (error instanceof NotFoundError) return new Response("Already answered, or too late.", { status: 410 })
    throw error
  }
}
```

```ts title="src/client.ts"
import { aws } from "@portask/aws"
import { createClient } from "portask"
import type * as tasks from "./tasks/refund"

export const client = createClient<typeof tasks>(aws({ app: "shop", stage: "prod" }))
```

:::caution
Don't complete the event when the link itself is opened. Mail programs open links to check them. Let a button send the
answer, and take `by` from the person's sign-in instead of trusting the request.
:::
