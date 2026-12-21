---
title: Do something later
description: Send a reminder in three days, and drop it if it is no longer needed.
sidebar:
  order: 5
---

There is no "start later" option, because a task can simply sleep first:

```ts title="src/tasks/cart-reminder.ts"
import { task } from "portask"
import { z } from "zod"

export const cartReminder = task({
  id: "cart-reminder",
  input: z.object({ userId: z.string(), cartId: z.string() }),
  run: async ({ userId, cartId }, ctx) => {
    await ctx.sleep("give them time", "3d")

    const orders = await ctx.step("look for an order", () => db.orders.listFor(userId))
    if (orders.some((order) => order.id === cartId)) return "bought"

    const user = await ctx.step("load user", () => db.users.get(userId))
    await ctx.step("remind", () => mailer.send(user.email, "You left something in your cart"))
    return "reminded"
  },
})
```

It checks again after the sleep, because a lot can change in three days. That is more robust than cancelling the run when
the user buys something.

If you do want to cancel it, keep the run's ID:

```ts
const run = await client.trigger("onboard-user", { userId: user.id })
await db.orders.insert({ cartId: id, reminderRunId: run.id })
// later
await client.runs.cancel(run.id)
```
