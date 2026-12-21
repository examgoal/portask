---
title: Topics
description: Publish a message once and let any number of functions react to it.
---

A topic decouples the code where something happens from the code that reacts to it:

```ts title="src/functions/orders.ts"
import { http, subscribe, topic } from "portask"
import { z } from "zod"

export const orderPaid = topic({ id: "order-paid", schema: z.object({ orderId: z.string(), email: z.string() }) })

export const pay = http({
  id: "pay",
  route: "POST /orders/{id}/payments",
  run: async ({ params }, ctx) => ctx.publish(orderPaid, { orderId: params.id, email: user.email }),
})

export const sendReceipt = subscribe({
  id: "send-receipt",
  topic: orderPaid,
  run: async ({ orderId, email }) => mailer.send(email, `Your receipt for ${orderId}`),
})

export const updateStats = subscribe({
  id: "update-stats",
  topic: orderPaid,
  run: async ({ orderId }, ctx) => ctx.log.info("Paid", { orderId }),
})
```

Each subscriber gets every message, and one that fails doesn't hold up the others. A message is checked against the schema
when it is published and again when it arrives.

Your app publishes with the [client](/portask/start/trigger/#topics-queues-and-functions). From a terminal:

```sh
npx portask trigger order-paid '{"orderId":"7","email":"ada@example.com"}'
```

## When a subscriber fails

AWS calls it again twice, after about one and then two more minutes. After that the message is gone for this subscriber,
unless you set a [`deadLetterArn`](/portask/reference/aws/). A `NonRetryableError`, or a message that doesn't match the schema,
isn't tried again.

If that isn't enough, let the subscriber pass the message on to a [queue](/portask/functions/queues/), which has retries of
its own and keeps what fails.

## Good to know

- **At least once.** A message can arrive twice. Make subscribers safe to repeat.
- **No order.** Messages can overtake each other.
- **256 KB** is the most that SNS takes for one message by default. Send IDs instead of large data.
- To listen to a topic that you didn't make with portask, such as one for CloudWatch alarms, use
  [`sns`](/portask/functions/events/#an-sns-topic-of-your-own).
