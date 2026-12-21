---
title: task and event
description: The options of task(), event() and unchecked().
---

## `task(options)`

```ts
import { task } from "portask"
import { z } from "zod"

export const charge = task({
  id: "charge-customer",
  input: z.object({ customerId: z.string(), amount: z.number() }),
  retry: { maxAttempts: 5 },
  maxDuration: "1d",
  onFailure: ({ error, input, log }) => log.error("Not charged", { customer: input?.customerId, error: error.message }),
  run: async ({ customerId, amount }, ctx) => {
    return ctx.step("charge", async ({ idempotencyKey }) => {
      const payment = await payments.charge({ customerId, amount }, { idempotencyKey })
      return payment.id
    })
  },
})
```

| Option        | Type                                                                      | Default         |
| ------------- | ------------------------------------------------------------------------- | --------------- |
| `id`          | `string`: a letter, then up to 63 letters, digits, `-` and `_`                           | required        |
| `run`         | `(input, ctx) => Promise<Output>`                                         | required        |
| `input`       | a [Standard Schema](https://standardschema.dev)                           | no input        |
| `retry`       | [`RetryPolicy`](#retrypolicy) or `false`                                  | 3 attempts      |
| `maxDuration` | [`Duration`](#duration), `"1s"` to `"366d"`                               | `"30d"`         |
| `schedule`    | `{ cron, timezone?, input? }`, see [Schedules](/portask/write/schedules/) | none            |
| `onFailure`   | `(failure: TaskFailure) => unknown`                                       | none            |
| `platform`    | `{ aws?: AwsOptions }`, see [AWS settings](/portask/reference/aws/)       | from the config |

### `TaskFailure`

`onFailure` is called when a run has failed. It runs like a step, with the task's retry policy.
[Monitoring](/portask/operate/monitoring/#hear-about-failures) says when it isn't called.

| Property | Type             |                                             |
| -------- | ---------------- | ------------------------------------------- |
| `error`  | `Error`          | What `run` threw                            |
| `input`  | the task's input | `undefined` if the input itself was invalid |
| `run`    | `RunInfo`        | `{ id, taskId, scheduledAt? }`              |
| `log`    | `Logger`         | `debug`, `info`, `warn` and `error`         |

### `RetryPolicy`

| Field          | Default |                                             |
| -------------- | ------- | ------------------------------------------- |
| `maxAttempts`  | `3`     | Includes the first attempt                  |
| `initialDelay` | `"1s"`  | Wait before the second attempt              |
| `maxDelay`     | `"5m"`  | Longest wait between attempts               |
| `backoff`      | `2`     | Multiplies the wait after each attempt      |
| `jitter`       | `true`  | Shortens each wait at random, by up to half |

### `Duration`

A string with a number and a unit: `"500ms"`, `"30s"`, `"5m"`, `"2h"`, `"3d"` or `"1w"`.

## `event(options)`

```ts
import { event } from "portask"
import { z } from "zod"

export const paid = event({ id: "paid", schema: z.object({ amount: z.number() }) })
```

| Option   | Type                                                            |
| -------- | --------------------------------------------------------------- |
| `id`     | `string`: a letter, then up to 63 letters, digits, `-` and `_`                 |
| `schema` | a [Standard Schema](https://standardschema.dev) for the payload |

Export events next to your tasks, so that the [client](/portask/reference/client/) knows their payload types.

## `unchecked<T>()`

A schema that only gives a type. Nothing is checked when the task runs.

```ts
import { task, unchecked } from "portask"

export const greet = task({ id: "greet", input: unchecked<{ name: string }>(), run: async ({ name }) => name })
```

## Types

`TaskInput<typeof charge>` is what triggering the task takes, and `TaskOutput<typeof charge>` is what it returns.
