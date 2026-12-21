---
title: The task context
description: Every method of ctx.
---

`run` receives `ctx` as its second argument, and each branch of `ctx.all` and `ctx.map` receives its own. Names are for
people: they show up in the dashboard, in AWS and in errors. They can repeat, are at most 100 characters long and can't
start with `$`.

| Method                                            | Returns               |                                                                                    |
| ------------------------------------------------- | --------------------- | ---------------------------------------------------------------------------------- |
| `step(name, fn)`, `step(name, options, fn)`       | the function's result | Runs a function and records its result. [Steps](/portask/write/steps/)             |
| `sleep(name, duration)`                           |                       | Pauses for a time. [Sleeps](/portask/write/waiting/#sleep)                         |
| `sleepUntil(name, date)`                          |                       | Pauses until a date, or continues at once if it has passed                         |
| `waitForEvent(name, event, { timeout, notify? })` | the event's payload   | Pauses until someone completes the event. [Events](/portask/write/waiting/#events) |
| `call(task, input)`                               | the task's output     | Runs another task and waits for it                                                 |
| `start(task, input)`                              | a run handle          | Starts another task and doesn't wait                                               |
| `publish(topic, message)`                         |                       | Publishes to a [topic](/portask/functions/topics/). Retried like a step               |
| `send(queue, message, { delay? })`                |                       | Adds a message to a [queue](/portask/functions/queues/). Retried like a step          |
| `all(name, branches, { concurrency? })`           | a tuple of results    | Runs different branches at once. [Parallel work](/portask/write/parallel/)         |
| `map(name, items, fn, { concurrency? })`          | an array of results   | Runs one branch per item                                                           |
| `now()`                                           | `Date`                | The current time, the same on every replay                                         |
| `uuid()`                                          | `string`              | A random UUID, the same on every replay                                            |

| Property | Type      |                                                                             |
| -------- | --------- | --------------------------------------------------------------------------- |
| `run`    | `RunInfo` | `{ id, taskId, scheduledAt? }`. `scheduledAt` is only set on scheduled runs |
| `log`    | `Logger`  | `debug`, `info`, `warn` and `error`, each with a message and optional data  |

## Step options

| Option    | Type                                                             | Default    |
| --------- | ---------------------------------------------------------------- | ---------- |
| `retry`   | [`RetryPolicy`](/portask/reference/task/#retrypolicy) or `false` | the task's |
| `timeout` | [`Duration`](/portask/reference/task/#duration), up to 24 days   | none       |

`retry` overrides the task's policy field by field.

## What a step's function receives

| Property         | Type          |                                                                                    |
| ---------------- | ------------- | ---------------------------------------------------------------------------------- |
| `attempt`        | `number`      | `1` on the first attempt                                                           |
| `signal`         | `AbortSignal` | Aborted when the attempt times out or the run stops                                |
| `idempotencyKey` | `string`      | The same for every attempt of this step in this run, and different everywhere else |
| `log`            | `Logger`      | Logs on every attempt                                                              |

## What can be stored

Inputs, outputs, results of steps and branches, and event payloads can hold plain objects and arrays, strings, numbers
(`NaN` and infinities too), booleans, `null`, `undefined`, `Date`, `Map`, `Set`, `bigint`, `Uint8Array` and `Buffer`, up to
1 MB each. TypeScript rejects other results where it can, and a `SerializationError` says what is wrong otherwise.
