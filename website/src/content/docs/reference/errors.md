---
title: Errors
description: Every error class that portask throws.
---

All of them extend `PortaskError` and are exported from `portask`. `instanceof` also works on errors that were recorded and
read back, such as `run.error` or an error you catch after a replay.

## In a task

| Error               | When                                                                                | Properties                    |
| ------------------- | ----------------------------------------------------------------------------------- | ----------------------------- |
| `StepFailedError`   | A step used up its attempts                                                         | `step`, `cause`               |
| `TaskCallError`     | A task started with `ctx.call` did not complete                                     | `taskId`, `cause`             |
| `EventTimeoutError` | Nobody completed an event in time                                                   | `eventId`                     |
| `EventFailedError`  | An event was failed, or its `notify` kept throwing                                  | `eventId`, `cause`            |
| `StepTimeoutError`  | An attempt took too long. The `cause` of a `StepFailedError` if it was the last one |                               |
| `ValidationError`   | An input or payload did not match its schema                                        | `issues: { path, message }[]` |

## Throw them yourself

| Error               | Effect, in a step or a function                                                                    |
| ------------------- | ---------------------------------------------------------------------------------------- |
| `NonRetryableError` | Fails the step at once. In a function: this message or event isn't tried again                                                                   |
| `RetryAfterError`   | Chooses when the next attempt runs: `new RetryAfterError("Busy", { retryAfter: "30s" })` |

`RetryAfterError` works in steps and queues. `HttpError(status, message)` answers a request with that status, in
[`http` functions](/portask/functions/http/#the-response).

If `retryAfter` isn't a valid duration, the usual delay applies.

## Mistakes in a task

These are never retried. Fix the code.

| Error                 | When                                                                      |
| --------------------- | ------------------------------------------------------------------------- |
| `TaskUsageError`      | `ctx` was used in a way that can't be replayed, such as two calls at once |
| `NonDeterminismError` | A replay took a different path than the record                            |
| `SerializationError`  | A value can't be stored, or is larger than 1 MB                           |

## From the client

`NotFoundError`, `IdempotencyConflictError`, `ValidationError` and `SerializationError`. See [The
client](/portask/reference/client/#errors).

## What is recorded of an error

The name, the message, the stack, the `cause` (up to five levels) and, if set, `code`, `status` and `statusCode`. Other
properties are dropped, because they can hold secrets such as request headers. Messages longer than 8,000 characters are
shortened.
