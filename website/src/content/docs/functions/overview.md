---
title: Functions or tasks?
description: portask deploys two kinds of code. How they differ, and which one you need.
---

portask has two building blocks. Both are typed, run in `portask dev` and are deployed together.

A **function** is an ordinary Lambda function. It runs once from start to end, within minutes:

| Define it with                               | It runs when                                        | On AWS                     |
| -------------------------------------------- | --------------------------------------------------- | -------------------------- |
| [`http`](/portask/functions/http/)           | someone sends a request                             | API Gateway                |
| [`subscribe`](/portask/functions/topics/)    | a message is published to a topic                   | SNS                        |
| [`queue`](/portask/functions/queues/)        | a message is sent to the queue                      | SQS                        |
| [`fn`](/portask/functions/events/)           | your app calls it, or on a schedule                 | Lambda, EventBridge        |
| [`fn` with `on`](/portask/functions/events/) | something happens in AWS, such as an upload to S3   | EventBridge, SNS or SQS    |

A **[task](/portask/write/tasks/)** is durable. It records each step, can wait for days, and continues where it was after a
crash or a deploy.

## Which one?

Use a **function** when the work is short and can simply start again from the beginning: answer a request, resize an image,
write a row.

Use a **task** when starting again would do harm or waste a lot: several steps with side effects, waiting for a person or a
date, or work that takes longer than 15 minutes.

They work well together. A common pair is an endpoint that answers at once and starts a task that does the work:

```ts title="src/functions/signup.ts"
import { http } from "portask"
import { z } from "zod"
import { onboard } from "../tasks/index"

export const signUp = http({
  id: "sign-up",
  route: "POST /signups",
  body: z.object({ userId: z.string() }),
  run: async ({ body: { userId } }, ctx) => {
    const run = await ctx.start(onboard, { userId }, { idempotencyKey: userId })
    return Response.json({ runId: run.id }, { status: 202 })
  },
})
```

## Where they go

Export functions, topics and queues from files that match `functions` in your
[config](/portask/reference/configuration/). The default is `src/functions/**/*.ts`. Tasks can be in these files too, and
functions in task files.

An ID is unique among everything in a project. Treat it as permanent: a new ID is a new function.

:::caution
The rules of [replay](/portask/start/how-it-works/) are for tasks. A function has no `ctx.step`, and nothing in it is
recorded. If it fails halfway, the next attempt does everything again.
:::

## What every function can do

`run` gets `ctx` as its second argument:

```ts title="src/functions/example.ts"
import { subscribe } from "portask"
import { onboard } from "../tasks/index"
import { makeThumbnail, orderPaid } from "./index"

export const example = subscribe({
  id: "example",
  topic: orderPaid,
  run: async ({ orderId }, ctx) => {
    ctx.log.info("Paid", { orderId }) // structured, with the request's ID
    await ctx.start(onboard, { userId: "u1" }) // starts a task and doesn't wait
    await ctx.publish(orderPaid, { orderId }) // tells every subscriber
    await ctx.send(makeThumbnail, { url }, { delay: "5m" }) // adds work to a queue
  },
})
```

Tasks have `ctx.publish` and `ctx.send` too. There, each is a recorded operation of its own, like `ctx.start`, so don't put it in
a step.

To use a function's logic in another one, import and call the plain TypeScript function behind it.
