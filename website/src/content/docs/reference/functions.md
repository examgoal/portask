---
title: Functions
description: Every option of http, topic, subscribe, queue and fn.
---

All are imported from `portask`. They share these options:

| Option     |                                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------ |
| `id`       | Unique among all functions, tasks and topics. Up to 64 letters, digits, `-` and `_`, starting with a letter  |
| `platform` | Settings for one platform, such as [`{ aws: { memory: 1024 } }`](/portask/reference/aws/). Topics have none  |
| `run`      | Your code. Topics have none                                                                                  |

## `http`

`run({ params, query, body, request }, ctx)` returns a `Response`, or a value to send as JSON. See
[HTTP endpoints](/portask/functions/http/).

| Option  |                                                                                 |
| ------- | ------------------------------------------------------------------------------- |
| `route` | A method and a path, such as `"GET /orders/{id}"`, or `"*"` for everything else |
| `query` | A schema for the query string                                                   |
| `body`  | A schema for a JSON or form body                                                |

`new HttpError(status, message, { details?, headers?, cause? })` answers with that status, from 400 to 599. The body is
`{ "error": { "message", "details" } }`.

## `topic`

`topic({ id, schema })` has no code of its own. See [Topics](/portask/functions/topics/).

## `subscribe`

`run(message, ctx)` is called for every message of the `topic` in its options.

## `queue`

`run(message, ctx)` is called for every message. `ctx.attempt` is `1` the first time. See
[Queues](/portask/functions/queues/).

| Option        | Default       |                                                           |
| ------------- | ------------- | --------------------------------------------------------- |
| `schema`      | required      | Checks messages                                           |
| `retry`       | 5 attempts    | [`RetryPolicy`](/portask/reference/task/#retrypolicy) or `false` |
| `batchSize`   | `10`          | Messages per invocation, 1 to 10                          |
| `concurrency` | no limit      | Invocations at once, 2 to 1,000                           |

## `fn`

`run(input, ctx)` returns the result. See [Plain functions](/portask/functions/events/).

| Option     |                                                                                                       |
| ---------- | ----------------------------------------------------------------------------------------------------- |
| `input`    | A schema for the input                                                                                |
| `schedule` | [`{ cron, timezone?, input? }`](/portask/write/schedules/). The due time is `ctx.scheduledAt`          |
| `on`       | A trigger from `@portask/aws/events`. Can't be combined with `input` or `schedule`                    |

## Triggers

From `@portask/aws/events`:

| Trigger                                  | The event                                                                        |
| ---------------------------------------- | -------------------------------------------------------------------------------- |
| `s3({ bucket, when?, prefix?, suffix? })` | `{ type, bucket, key, size?, etag?, versionId?, time }`                          |
| `eventBridge<Detail>({ pattern, bus? })` | The EventBridge event: `{ id, source, "detail-type", detail, time, … }`          |
| `sns({ topicArn })`                      | `{ messageId, message, subject?, attributes, time }`                             |
| `sqs({ queueArn, batchSize? })`          | `{ messageId, body, attributes, attempt }`                                       |

## The context

| Property or method                       |                                                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------- |
| `functionId`                             | The function's ID                                                               |
| `requestId`                              | Identifies this request, message or call. It is in every log line               |
| `log`                                    | `debug`, `info`, `warn` and `error`, each with a message and optional data      |
| `start(task, input, { idempotencyKey? })` | Starts a task and returns its run handle                                        |
| `publish(topic, message)`                | Publishes to every subscriber                                                   |
| `send(queue, message, { delay? })`       | Adds a message to a queue. `delay` is at most `"15m"`                           |

All three check the value against its schema first.

## Logs

`ctx.log` writes one JSON object per line, to the log group `/aws/lambda/<app>_<stage>_<id>`.
