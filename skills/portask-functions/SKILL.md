---
name: portask-functions
description: Write, change, call and test ordinary serverless functions with portask, a TypeScript library - HTTP endpoints (API Gateway), topics and subscribers (SNS), queues (SQS), scheduled or directly called functions, and functions that S3, EventBridge, SNS or SQS events start. Use when code imports http, topic, subscribe, queue or fn from "portask" or anything from "@portask/aws/events", or when the user wants an API endpoint, webhook, message queue, pub/sub or AWS event handler in a project with a portask.config.ts. For durable work with several steps or waits, use portask-tasks.
license: MIT
---

# Writing portask functions

A portask function is an ordinary Lambda function that runs once from start to end. The definition in code is all there is:
`portask deploy` creates the Lambda function and the API Gateway route, SNS topic, SQS queue, rule or schedule that calls it. Don't
write CloudFormation, SAM, CDK or handler signatures such as `(event, context)` for it.

## Function or task?

- **Function**: short work that can simply start again from the beginning. Answer a request, resize an image, write a row.
- **Task** (`portask-tasks` skill): several steps with side effects, waiting for a person or a date, or more than 15 minutes.
- **Both**: an endpoint that validates, starts a task with `ctx.start` and answers `202` with the run's ID. API Gateway stops
  waiting after 30 seconds, so never do long work in `http`.

## Look first

- `portask.config.ts` has the globs: `functions` (default `src/functions/**/*.ts`) and `tasks` (default `src/tasks/**/*.ts`).
- Follow the style, schema library and file layout of existing functions.
- Without portask in the project: `npm install portask @portask/aws`, `npm install -D @portask/cli`, then `npx portask init`.
- Imports in the examples have no file extension. If the project uses `module: nodenext`, write `./email.js`.

## The rules

1. **Endpoints are public.** Check who is calling in every `http` function that isn't meant for everyone, and check that the
   caller may see the thing whose ID they sent. Tell the user when you add an endpoint without a check.
2. **Messages and events can arrive twice, in any order.** Make `subscribe`, `queue` and `fn` with `on` safe to repeat: upsert, or
   pass an idempotency key on.
3. **Export every definition** from a file that the globs match. An ID is unique among all functions, tasks and topics, and
   permanent: a new ID is a new function.
4. **There is no `ctx.step` in a function**, and nothing is recorded. A retry does everything again.
5. **Send IDs, not data.** A topic message can have 256 KB, a queue message 1 MB, a request or response 6 MB.
6. **Don't change a function into a task** or back under the same ID. AWS can't, so the deploy refuses.

## Definitions

```ts title="src/functions/orders.ts"
import { HttpError, http, NonRetryableError, queue, subscribe, topic } from "portask"
import { z } from "zod"

export const orderPaid = topic({ id: "order-paid", schema: z.object({ orderId: z.string() }) })

export const getOrder = http({
  id: "get-order",
  route: "GET /orders/{id}",
  run: async ({ params, request }) => {
    const userId = await signedInUser(request)
    const order = await db.orders.get(params.id)
    if (!order || !(await mayRead(userId, order.id))) throw new HttpError(404, "There is no such order")
    return order // sent as JSON
  },
})

export const pay = http({
  id: "pay",
  route: "POST /orders/{id}/payments",
  body: z.object({ amount: z.number().positive() }), // anything else gets a 400
  run: async ({ params, body, request }, ctx) => {
    await signedInUser(request)
    await payments.charge({ orderId: params.id, amount: body.amount }, { idempotencyKey: params.id })
    await ctx.publish(orderPaid, { orderId: params.id })
    return new Response(null, { status: 202 })
  },
})

export const onPaid = subscribe({
  id: "on-paid",
  topic: orderPaid,
  run: ({ orderId }, ctx) => ctx.send(printLabel, { orderId }),
})

export const printLabel = queue({
  id: "print-label",
  schema: z.object({ orderId: z.string() }),
  concurrency: 5, // invocations at once, at least 2
  retry: { maxAttempts: 5, initialDelay: "10s" },
  run: async ({ orderId }, ctx) => {
    const order = await db.orders.get(orderId)
    if (!order) throw new NonRetryableError(`There is no order ${orderId}`) // straight to the dead letter queue
    ctx.log.info("Printing", { orderId, attempt: ctx.attempt })
  },
})

/** Throws an HttpError with status 401 if nobody is signed in. */
declare function signedInUser(request: Request): Promise<string>
declare function mayRead(userId: string, orderId: string): Promise<boolean>
```

- **Routes**: `GET /a/{id}`, `ANY /a`, `GET /files/{path+}` for the rest of the path, and `*` for everything else. No slash at the
  end. The types of `params` come from the route.
- **Query values are text.** Use `query: z.object({ limit: z.coerce.number().default(20) })`.
- **Raw body**, for example to check a webhook's signature: leave out `body` and read `await request.text()`.
- **Responses**: a `Response`, a value to send as JSON, or nothing for `204`. Throw `HttpError(status, message, { details, headers })`
  for errors. Other errors become a `500` that hides the message from the caller and logs it.
- **CORS** is one setting for all endpoints, `http: { cors: { origins: ["https://shop.example"] } }` in `portask.config.ts`. Headers
  that a function sets have no effect.
- **A whole router**, such as Hono, fits in one function: `route: "*"` and `run: ({ request }) => app.fetch(request)`.
- **A failing subscriber** is called again twice, minutes later, and then the message is gone. For anything that matters, let it
  `ctx.send` to a queue.

## Plain functions, schedules and AWS events

```ts title="src/functions/more.ts"
import { eventBridge, s3 } from "@portask/aws/events"
import { fn } from "portask"
import { z } from "zod"

// Called from the app: await client.call("convert", { html })
export const convert = fn({
  id: "convert",
  input: z.object({ html: z.string() }),
  platform: { aws: { memory: 2048, timeout: 120 } },
  run: async ({ html }) => ({ length: html.length }),
})

export const cleanUp = fn({
  id: "clean-up",
  schedule: { cron: "0 3 * * *", timezone: "Europe/Berlin" },
  run: async (_, ctx) => ctx.log.info("Cleaning up", { due: ctx.scheduledAt }),
})

export const onUpload = fn({
  id: "on-upload",
  on: s3({ bucket: "shop-photos", prefix: "uploads/", suffix: ".jpg" }),
  run: async ({ bucket, key }, ctx) => ctx.log.info("New photo", { bucket, key }),
})

export const onStop = fn({
  id: "on-stop",
  on: eventBridge<{ state: string }>({
    pattern: { source: ["aws.ec2"], "detail-type": ["EC2 Instance State-change Notification"] },
  }),
  run: async ({ detail }, ctx) => ctx.log.warn("State", { state: detail.state }),
})
```

- `s3` needs a setting that portask doesn't make: the bucket has to **send its events to EventBridge**. Tell the user.
- A function that writes to the bucket that starts it runs forever. Use another bucket or a prefix that doesn't match.
- `sns({ topicArn })` and `sqs({ queueArn })` are for topics and queues that exist already. For new ones use `topic` and `queue`.
- With `sqs`, the function's `timeout` (60 by default) can't be longer than the queue's visibility timeout (30 by default).
- `import type {} from "@portask/aws"` somewhere in the project types `platform.aws`.

## From other code

Every function gets `ctx` with `log`, `requestId`, `start(task, input, { idempotencyKey? })`, `publish(topic, message)` and
`send(queue, message, { delay? })`, with a delay of at most `"15m"`. Tasks have `ctx.publish` and `ctx.send` too. There they are
recorded operations of their own, so call them directly and **not** inside `ctx.step`.

From an app, use the client. Functions have no other way to be called except by HTTP:

```ts title="src/app.ts"
import { aws } from "@portask/aws"
import { createClient, devServer } from "portask"
import type * as more from "./functions/more" // types only
import type * as orders from "./functions/orders"

const client = createClient<typeof more & typeof orders>(
  process.env.NODE_ENV === "production" ? aws({ app: "shop", stage: "prod" }) : devServer(),
)

await client.publish("order-paid", { orderId: "7" })
await client.send("print-label", { orderId: "7" }, { delay: "5m" })
const { length } = await client.call("convert", { html: "<b>Hi</b>" })
```

## Test it

Nothing is sent or deployed. Test the normal path, a refused request, and a failing message:

```ts title="test/orders.test.ts"
import { createTestRunner } from "portask/testing"
import { expect, it } from "vitest"
import { onPaid, pay, printLabel } from "../src/functions/orders"

it("refuses a negative amount", async () => {
  const response = await createTestRunner().request(pay, { params: { id: "7" }, body: { amount: -1 } })
  expect(response.status).toBe(400)
})

it("prints a label for a paid order", async () => {
  const t = createTestRunner()
  expect(await t.deliver(onPaid, { orderId: "7" })).toEqual({ status: "completed" })
  expect(t.outbox.sent).toEqual([{ queue: "print-label", message: { orderId: "7" } }])
})

it("gives up on an order that doesn't exist", async () => {
  expect(await createTestRunner().deliver(printLabel, { orderId: "nope" })).toMatchObject({ status: "failed" })
})
```

`request(fn, { params, query, body, headers })` or `request(fn, new Request(…))`, `deliver(fn, message, { attempt? })` with a status of
`"completed"`, `"retrying"` or `"failed"`, and `call(fn, input)`. For a function with `on`, pass one event as the input.
`t.outbox` has `started`, `published` and `sent`. Mock databases and services with the test framework.

## Before you say it is done

1. Type-check and run the tests.
2. Try it with `npx portask dev`, which doesn't exit by itself. Endpoints are on the port after the dashboard's:
   `curl http://127.0.0.1:4401/orders/7`. For the others: `npx portask trigger <id> '<json>'`.
3. Say which endpoints are open to everyone, and which AWS settings the user has to make.

Deploying changes the user's AWS account. Don't do it unless they ask. The `portask-aws` skill covers it.

Documentation for language models: <https://examgoal.github.io/portask/llms.txt>
