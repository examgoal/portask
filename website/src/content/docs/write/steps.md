---
title: Steps and retries
description: Do work in steps that are recorded, retried and safe to repeat.
---

```ts
const user = await ctx.step("load user", () => db.users.get(id))
```

A step runs until it succeeds, and then its result is recorded. Names are for you: they show up in the dashboard, in AWS
and in errors. A name can repeat, for example in a loop.

## What a step can return

Plain objects and arrays, strings, numbers, booleans, `null`, `undefined`, `Date`, `Map`, `Set`, `bigint`, `Uint8Array` and
`Buffer`. TypeScript rejects anything else, such as class instances and functions:

```ts
await ctx.step("load user", async () => {
  const user = await orm.users.find(id) // an instance of a class
  return { id: user.id, email: user.email } // return the fields you need
})
```

One result can be at most 1 MB. Store larger data elsewhere, such as in S3, and return a reference to it.

:::danger
Results are recorded and can be read by anyone who may look up the run. Don't return passwords, tokens or keys. Read a
secret inside the step that uses it.
:::

## Retries

A step that throws is tried again: 3 attempts by default, 1 second apart at first and doubling up to 5 minutes.

```ts
await ctx.step("charge", { retry: { maxAttempts: 8, initialDelay: "5s" } }, () => payments.charge(order))
```

| `retry`        | Default |                                              |
| -------------- | ------- | -------------------------------------------- |
| `maxAttempts`  | `3`     | Includes the first attempt                   |
| `initialDelay` | `"1s"`  | Wait before the second attempt               |
| `maxDelay`     | `"5m"`  | Longest wait between attempts                |
| `backoff`      | `2`     | `1` keeps the delay constant                 |
| `jitter`       | `true`  | Shortens each delay at random, by up to half |

Set `retry` on the task to change the default for all its steps. `retry: false` allows a single attempt. The task isn't
running while it waits for the next attempt.

### Decide case by case

```ts
import { NonRetryableError, RetryAfterError } from "portask"

await ctx.step("sync", async () => {
  const response = await fetch(url)
  if (response.status === 404) throw new NonRetryableError("The record is gone")
  if (response.status === 429) throw new RetryAfterError("Rate limited", { retryAfter: "30s" })
  if (!response.ok) throw new Error(`The API answered ${response.status}`)
  return (await response.json()) as { id: string }
})
```

`NonRetryableError` fails the step at once. `RetryAfterError` chooses when the next attempt runs. If its `retryAfter` isn't a
valid duration, the usual delay applies.

## Timeouts

```ts
await ctx.step("fetch page", { timeout: "20s" }, async ({ signal }) => {
  const response = await fetch(url, { signal })
  return response.text()
})
```

An attempt that takes longer fails and is retried. Pass `signal` on, so that the work really stops.

On AWS a step also has to finish within the function's [`timeout`](/portask/reference/aws/), which is 5 minutes by default
and 15 at most. A step that would run over it fails with a `StepTimeoutError`. Split longer work into several steps.

## Idempotency

A step can run **more than once**, because the machine may stop after the work is done but before that is recorded. Pass
`idempotencyKey` to services that accept one. It stays the same for every attempt of a step in a run, and differs
everywhere else.

```ts
await ctx.step("charge", ({ idempotencyKey }) => payments.charge(order, { idempotencyKey }))
```

For your own database, make the write repeatable: use an upsert, or a unique column that holds the key.

## How big should a step be?

One side effect per step is a good default. If a step charges a card and then sends an email, a failing email charges the
card again. Reading a few things in one step is fine.

Each step is recorded, which takes a few milliseconds and [costs a little](/portask/operate/limits/#cost). A loop over
10,000 rows should handle them in batches instead of one step per row.
