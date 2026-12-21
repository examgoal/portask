---
title: Handle errors
description: Catch failed operations, clean up, and tell failures apart.
---

A failed operation throws an ordinary error, and you can catch it:

```ts
import { EventTimeoutError } from "portask"

try {
  await ctx.waitForEvent("manager", approval, { timeout: "7d" })
} catch (error) {
  if (!(error instanceof EventTimeoutError)) throw error
  await ctx.step("escalate", () => slack.escalate(user))
}
```

An error that a task doesn't catch fails its run. Runs are not retried as a whole, only their steps.

| Error               | When                                                                             |
| ------------------- | -------------------------------------------------------------------------------- |
| `StepFailedError`   | A step used up its attempts. `cause` is its last error.                          |
| `TaskCallError`     | A task started with `ctx.call` did not complete. `cause` is why.                 |
| `EventTimeoutError` | Nobody completed the event in time.                                              |
| `EventFailedError`  | The event was failed, or `notify` kept throwing.                                 |
| `ValidationError`   | An input or event payload did not match its schema. `issues` lists the problems. |

[Errors](/portask/reference/errors/) lists all of them.

## Hear about failed runs

`onFailure` is called when a run has failed for good:

```ts title="src/tasks/import.ts"
import { task } from "portask"

export const importOrders = task({
  id: "import-orders",
  onFailure: ({ error, run }) => slack.post("#alerts", `${run.taskId} failed: ${error.message}`),
  run: async (_, ctx) => ctx.step("import", () => syncShop("main")),
})
```

It is retried like a step, and the run still counts as failed. [Monitoring](/portask/operate/monitoring/) covers the cases
it can't see, such as cancelled runs.

## Tell causes apart

`cause` keeps the name and message of the original error, and its `code` and `status` if it has them. It is rebuilt from its
record on a replay, so look at those instead of using `instanceof` for your own classes:

```ts
import { StepFailedError } from "portask"

async function charge() {
  try {
    await ctx.step("charge", () => payments.charge(order))
    return "paid"
  } catch (error) {
    if (error instanceof StepFailedError && error.cause.name === "CardDeclinedError") return "declined"
    throw error
  }
}
```

## Undo what was done

When a later part fails, undo the earlier ones in steps of their own:

```ts
const booking = await ctx.step("book flight", () => flights.book(trip))
try {
  await ctx.step("book hotel", () => hotels.book(trip))
} catch (error) {
  await ctx.step("cancel flight", () => flights.cancel(booking.id))
  throw error
}
```

:::caution
Code in `catch` and `finally` follows the same rule as the rest of a task: it can run again on a replay, so clean up in a
step. Neither runs when a run is cancelled or reaches its `maxDuration`.
:::
