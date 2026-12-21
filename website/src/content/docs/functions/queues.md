---
title: Queues
description: Work through messages at a pace you choose, with retries and a dead letter queue.
---

```ts title="src/functions/thumbnails.ts"
import { queue } from "portask"
import { z } from "zod"

export const makeThumbnail = queue({
  id: "make-thumbnail",
  schema: z.object({ url: z.url() }),
  concurrency: 5,
  retry: { maxAttempts: 8, initialDelay: "10s" },
  run: async ({ url }, ctx) => {
    const key = await images.resize(url, 200)
    ctx.log.info("Resized", { key, attempt: ctx.attempt })
  },
})
```

A queue and the function that works through it are one definition. Add a message from another function, from a task, or from
your app:

```ts no-check
await ctx.send(makeThumbnail, { url }) // in a function or a task
await client.send("make-thumbnail", { url }, { delay: "5m" }) // in your app
```

`delay` holds a message back for up to 15 minutes. To start something later than that, use a
[task that sleeps](/portask/recipes/delayed-start/).

## Options

| Option        | Default           |                                                                                                   |
| ------------- | ----------------- | ------------------------------------------------------------------------------------------------- |
| `schema`      | required          | Checks a message when it is sent and again when it arrives                                        |
| `retry`       | 5 attempts        | A [retry policy](/portask/reference/task/#retrypolicy), or `false`. The first retry comes after about 1 second |
| `batchSize`   | `10`              | How many messages one invocation gets at most, 1 to 10. They run at the same time                 |
| `concurrency` | as many as AWS allows | How many invocations run at once, 2 to 1,000. Messages at once: this times `batchSize`          |

For strictly one at a time per invocation, set `batchSize: 1`.

## When a message fails

Each message of a batch succeeds or fails by itself. A failed one comes back after the delay of the retry policy.
`NonRetryableError` gives up at once, and `RetryAfterError` chooses the delay. SQS allows about 11 hours at most.

A message that used up its attempts, or doesn't match the schema, moves to the **dead letter queue**
`<app>_<stage>_<id>-dead` with the error attached. It stays there for up to 14 days. Put an alarm on that queue's length. When
the cause is fixed, move the messages back with **Start DLQ redrive** in the SQS console. Choose the original queue as a custom
destination, because portask moves messages there itself and SQS may not know where they came from.

When the function runs out of time or memory, it can't move the message itself. Then SQS does so, after `maxAttempts` deliveries
but not before the fifth. The reason is that SQS also counts a delivery for which your account had no free Lambda concurrency, and
such a message should get its turn. With `retry: false` it counts strictly: one delivery, whatever happens to it.

## Good to know

- **At least once.** A message can arrive twice, for example when the function is cut off after it did its work. Make `run`
  safe to repeat.
- **No order.** For steps that follow each other, use a [task](/portask/write/tasks/).
- **1 MB** is the most for one message.
- While a message is worked on, nobody else gets it, for six times the function's `timeout`.

## Queue or task?

A queue suits lots of small, independent pieces of work, and a service that must not get too many requests at once. It is also
cheaper per piece. A task suits work with several steps, or work whose result you want to look up. A queue can start tasks,
to limit how fast they start.
