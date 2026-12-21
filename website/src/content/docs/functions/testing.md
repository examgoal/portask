---
title: Test functions
description: Send requests and messages to your functions in a unit test, and look at what they sent out.
---

The [test runner](/portask/write/testing/) for tasks tests functions too. Nothing is deployed or sent.

```ts title="test/orders.test.ts"
import { createTestRunner } from "portask/testing"
import { expect, it } from "vitest"
import { charge, orderPaid, pay } from "../src/functions/orders"

it("publishes a payment", async () => {
  const t = createTestRunner()

  const response = await t.request(pay, { params: { id: "7" }, body: { amount: 20 } })

  expect(response.status).toBe(202)
  expect(t.outbox.published).toEqual([{ topic: orderPaid.id, message: { orderId: "7" } }])
})

it("refuses a negative amount", async () => {
  const response = await createTestRunner().request(pay, { params: { id: "7" }, body: { amount: -1 } })
  expect(response.status).toBe(400)
})

it("tries again when the bank is busy", async () => {
  const t = createTestRunner()
  expect(await t.deliver(charge, { amount: 20 })).toMatchObject({ status: "retrying" })
  expect(await t.deliver(charge, { amount: 20 }, { attempt: 2 })).toEqual({ status: "completed" })
})
```

```ts title="src/functions/orders.ts" collapse={1-30}
import { http, queue, topic } from "portask"
import { z } from "zod"

export const orderPaid = topic({ id: "order-paid", schema: z.object({ orderId: z.string() }) })

export const pay = http({
  id: "pay",
  route: "POST /orders/{id}/payments",
  body: z.object({ amount: z.number().positive() }),
  run: async ({ params }, ctx) => {
    await ctx.publish(orderPaid, { orderId: params.id })
    return new Response(null, { status: 202 })
  },
})

export const charge = queue({
  id: "charge",
  schema: z.object({ amount: z.number() }),
  run: async (_, ctx) => {
    if (ctx.attempt === 1) throw new Error("The bank is busy")
  },
})
```

| Method                                              | For                    |                                                                              |
| --------------------------------------------------- | ---------------------- | ---------------------------------------------------------------------------- |
| `request(fn, { params, query, body, headers })`     | `http`                 | Resolves with the `Response`. Takes a `Request` instead, for full control    |
| `deliver(fn, message, { attempt? })`                | `subscribe`, `queue`   | Delivers a message once and says what happens to it                          |
| `call(fn, input)`                                   | `fn`                   | Resolves with the result, or throws. For an `on` function, pass one event    |

`deliver` resolves with a `status` of `"completed"`, `"retrying"` or `"failed"`, and with the `error`. For a queue, `retryInMs`
is the delay before the next attempt.

`t.outbox` collects what your code sent out, in order: `started` tasks, `published` messages and `sent` messages. None of it is
delivered, so each test covers one function. Tasks that a task starts do run.

Everything else runs for real. To replace a database or a service, use the mocks of your test framework.
