---
title: The client
description: createClient, its transports and every method.
---

```ts
import { aws } from "@portask/aws"
import { createClient } from "portask"
import type * as tasks from "./tasks"

const client = createClient<typeof tasks>(aws({ app: "shop", stage: "prod" }))
```

## Where it connects

| Transport                               |                                                                                                   |
| --------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `aws({ app, stage, region?, lambda?, sns?, sqs? })` | What you deployed to AWS. `lambda`, `sns` and `sqs` take your own SDK clients, for example with other credentials |
| `devServer({ url? })`                   | What runs under `portask dev`. `url` defaults to `PORTASK_DEV_URL`, then `http://127.0.0.1:4400`      |

`aws` comes from `@portask/aws`, and `devServer` from `portask`. Creating a client makes no request.

## Runs

| Method                                      | Returns       |                                                                                           |
| ------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------- |
| `trigger(task, input, { idempotencyKey? })` | `RunHandle`   | Starts a run. `task` is an ID, or the task itself to also check the input first           |
| `runs.get(run)`                             | `Run`         | The run's state. `run` is a handle or an ID                                               |
| `runs.wait(run, { timeout?, interval? })`   | `FinishedRun` | Polls until the run ends. Throws after `timeout`, by default `"1m"`. `interval` is `"1s"` |
| `runs.cancel(run)`                          |               | Stops the run. Does nothing if it has ended                                               |

A `RunHandle` is `{ id, taskId }`. With a handle from `trigger` the output is typed. With just an ID it is `unknown`.

A `Run` has `id`, `taskId`, `startedAt` and `status`. The rest depends on the status:

| `status`                                 | Also has            |
| ---------------------------------------- | ------------------- |
| `"running"`                              |                     |
| `"completed"`                            | `endedAt`, `output` |
| `"failed"`, `"cancelled"`, `"timed-out"` | `endedAt`, `error`  |

Cancelling a run doesn't cancel tasks that it started with `ctx.call` or `ctx.start`.

## Events

| Method                                   |                                                                                         |
| ---------------------------------------- | --------------------------------------------------------------------------------------- |
| `events.complete(event, token, payload)` | Completes a wait. `event` is an ID, or the event itself to also check the payload first |
| `events.fail(token, reason)`             | Fails a wait. The task gets an `EventFailedError` with the reason                       |

## Functions and messages

| Method                             | Returns    |                                                                                    |
| ---------------------------------- | ---------- | ---------------------------------------------------------------------------------- |
| `call(fn, input)`                  | its result | Calls an [`fn`](/portask/functions/events/) and waits. Throws what it threw        |
| `publish(topic, message)`          |            | Sends a message to every subscriber of a [topic](/portask/functions/topics/)       |
| `send(queue, message, { delay? })` |            | Adds a message to a [queue](/portask/functions/queues/). `delay` is at most `"15m"` |

Each takes an ID, or the function, topic or queue itself to also check the value first.

## Errors

| Error                      | When                                                                        |
| -------------------------- | --------------------------------------------------------------------------- |
| `NotFoundError`            | There is no such task, function, topic, queue or run, or nothing waits for that token any more      |
| `IdempotencyConflictError` | The key was used before with a different input                              |
| `ValidationError`          | You passed the task or event itself, and the value doesn't match its schema |
| `SerializationError`       | The input or payload can't be stored                                        |

Anything else comes from AWS, for example when the app lacks a [permission](/portask/operate/permissions/#for-your-app).

## List the runs of a task

This one is specific to AWS, newest first:

```ts
import { listRuns } from "@portask/aws"

const recent = await listRuns({ app: "shop", stage: "prod" }, "onboard-user", 20)
```
