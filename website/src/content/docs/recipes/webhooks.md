---
title: Handle a webhook
description: Answer fast, work later, and never process the same delivery twice.
sidebar:
  order: 2
---

Providers expect an answer within seconds and send a webhook again when they don't get one. So the handler only starts a
task, with the provider's event ID as the key:

```ts title="src/routes/webhook.ts"
import { client } from "../client"

export async function POST(request: Request): Promise<Response> {
  const body = await request.text()
  if (!isSigned(body, request.headers.get("x-signature"))) return new Response("Bad signature", { status: 401 })

  const delivery = JSON.parse(body) as { id: string; orderId: string }
  await client.trigger("order-paid", { orderId: delivery.orderId }, { idempotencyKey: delivery.id })
  return new Response(null, { status: 202 })
}

/** Each provider describes how to do this. */
declare function isSigned(body: string, signature: string | null): boolean
```

A second delivery has the same ID, so `trigger` returns the first run. If starting the task fails, the handler throws, and
the provider tries again later.

```ts title="src/tasks/order-paid.ts"
import { task } from "portask"
import { z } from "zod"

export const orderPaid = task({
  id: "order-paid",
  input: z.object({ orderId: z.string() }),
  run: async ({ orderId }, ctx) => {
    await ctx.step("ship", () => db.orders.insert({ orderId, state: "to ship" }))
    await ctx.step("thank", () => mailer.send(orderId, "Thank you for your order!"))
  },
})
```

```ts title="src/client.ts"
import { aws } from "@portask/aws"
import { createClient } from "portask"
import type * as tasks from "./tasks/order-paid"

export const client = createClient<typeof tasks>(aws({ app: "shop", stage: "prod" }))
```

Keys are remembered until [`retentionDays`](/portask/reference/aws/) after the run has ended, 14 days by default. Providers
usually give up long before that.
