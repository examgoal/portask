---
title: Handle a webhook
description: Answer fast, work later, and never process the same delivery twice.
sidebar:
  order: 2
---

Providers expect an answer within seconds and send a webhook again when they don't get one. So the handler only starts a
task, with the provider's event ID as the key:

```ts title="src/functions/webhook.ts"
import { HttpError, http } from "portask"
import { orderPaid } from "../tasks/order-paid"

export const webhook = http({
  id: "payment-webhook",
  route: "POST /webhooks/payments",
  run: async ({ request }, ctx) => {
    const body = await request.text()
    if (!isSigned(body, request.headers.get("x-signature"))) throw new HttpError(401, "Bad signature")

    const delivery = JSON.parse(body) as { id: string; orderId: string }
    await ctx.start(orderPaid, { orderId: delivery.orderId }, { idempotencyKey: delivery.id })
    return new Response(null, { status: 202 })
  },
})

/** Each provider describes how to do this. */
declare function isSigned(body: string, signature: string | null): boolean
```

There is no `body` schema here, because signatures cover the exact text that was sent.

## In your own web framework

The same works with a [client](/portask/start/trigger/) in a route of your app:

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

## The task

A second delivery has the same ID, so the first run is returned. If starting the task fails, the handler answers with an error,
and the provider tries again later.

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
