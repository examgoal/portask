---
title: portask/testing
description: Every method of the test runner, and what a run returns.
---

```ts
import { createTestRunner } from "portask/testing"

const t = createTestRunner({ now: new Date("2027-01-01T00:00:00Z") })
```

`now` sets when the virtual clock starts. It defaults to the current time.

| Method                                  |                                                                                        |
| --------------------------------------- | -------------------------------------------------------------------------------------- |
| `run(task, input, { idempotencyKey? })` | Runs a task to the end                                                                 |
| `mockStep(name, fn)`                    | Replaces the function of every step with this name. If `fn` throws, the attempt fails  |
| `mockTask(task, fn)`                    | Replaces a task that is called or started. `fn` gets the validated input               |
| `onEvent(event, fn)`                    | Answers each wait for the event with what `fn` returns. Without it, the wait times out |
| `request(fn, { params, query, body, headers })` | Sends a request to an [`http` function](/portask/functions/testing/). Resolves with the `Response` |
| `deliver(fn, message, { attempt? })`    | Delivers one message to a subscriber or queue. Resolves with `{ status, error?, retryInMs? }` |
| `call(fn, input)`                       | Calls an `fn` and resolves with its result                                             |

`outbox` has what was sent out: `{ started, published, sent }`.

The mocks return the runner, so you can chain them, and they stay for later runs of the same runner.

## The result

| Property     |                                                                              |
| ------------ | ---------------------------------------------------------------------------- |
| `status`     | `"completed"`, `"failed"`, `"cancelled"` or `"timed-out"`                    |
| `output`     | If completed                                                                 |
| `error`      | If not                                                                       |
| `unwrap()`   | Returns the output, or throws the error                                      |
| `operations` | `{ id, name, type, status, attempts }` for everything the task did, in order |
| `logs`       | `{ level, message, data? }` for each line from `ctx.log`                     |
| `elapsedMs`  | How long the run would have taken in real time                               |

`type` is `"step"`, `"sleep"`, `"call"`, `"event"`, `"fan-out"` or `"branch"`.

## What the clock covers

Sleeps, retry delays and event timeouts pass at once. Code inside your steps runs in real time, and so does a step's
`timeout`. Use a short one in tests of slow steps, or mock the step.
