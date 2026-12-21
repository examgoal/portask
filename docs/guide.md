# Guide

## Tasks

```ts
import { task } from "portask"
import { z } from "zod"

export const resize = task({
  id: "resize-image",
  input: z.object({ url: z.url(), width: z.number().default(800) }),
  retry: { maxAttempts: 5 },
  maxDuration: "1h",
  run: async ({ url, width }, ctx) => {
    const key = await ctx.step("resize", () => images.resize(url, width))
    return { key }
  },
})
```

| Option        | Meaning                                                                                                                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          | Names the task everywhere. Letters, digits, `-` and `_`, up to 64.                                                                                                                                  |
| `input`       | A schema from any [Standard Schema](https://standardschema.dev) library, such as Zod, Valibot or ArkType. Leave it out for tasks without input, or use `unchecked<T>()` for a type without a check. |
| `retry`       | Default for the task's steps. See [Retries](#retries).                                                                                                                                              |
| `maxDuration` | Fails a run that takes longer, waits included. Default `"30d"`, at most `"366d"`.                                                                                                                   |
| `schedule`    | Runs the task on a [schedule](#schedules).                                                                                                                                                          |
| `platform`    | Settings for one platform, such as `{ aws: { memory: 1024 } }`.                                                                                                                                     |

Export every task from a file that `tasks` in `portask.config.ts` matches.

## Steps

```ts
const user = await ctx.step("load user", () => db.users.get(id))

await ctx.step("charge", { retry: { maxAttempts: 8 }, timeout: "20s" }, ({ idempotencyKey, signal }) =>
  payments.charge(user, { idempotencyKey, signal }),
)
```

A step runs until it succeeds, and its result is recorded. A step can run **more than once**, because the machine may
stop after the work is done but before that is recorded. Pass `idempotencyKey` to services that accept one. It stays the
same for every attempt of a step.

Results can hold plain data and `Date`, `Map`, `Set`, `bigint` and `Uint8Array`. TypeScript rejects anything else, such
as class instances and functions. One value can be at most 1 MB, so store large data elsewhere and return a reference.

## Retries

A step that throws is tried again: 3 attempts by default, 1 second apart at first and doubling up to 5 minutes.

| `retry`        | Default |                                              |
| -------------- | ------- | -------------------------------------------- |
| `maxAttempts`  | `3`     | Includes the first attempt                   |
| `initialDelay` | `"1s"`  |                                              |
| `maxDelay`     | `"5m"`  |                                              |
| `backoff`      | `2`     | `1` keeps the delay constant                 |
| `jitter`       | `true`  | Shortens each delay at random, by up to half |

`retry: false` allows one attempt. Inside a step you can also decide case by case:

```ts
import { NonRetryableError, RetryAfterError } from "portask"

await ctx.step("sync", async () => {
  const response = await fetch(url)
  if (response.status === 404) throw new NonRetryableError("The record is gone")
  if (response.status === 429) throw new RetryAfterError("Rate limited", { retryAfter: "30s" })
  return (await response.json()) as { id: string }
})
```

## Waiting

```ts
await ctx.sleep("trial", "14d")
await ctx.sleepUntil("launch", new Date("2027-01-01T09:00:00Z"))
```

No compute runs while a task waits. Durations are a number and a unit: `ms`, `s`, `m`, `h`, `d` or `w`.

## Events

An event lets a task wait for something outside, such as a person's answer or a webhook.

```ts
export const approval = event({ id: "approval", schema: z.object({ ok: z.boolean() }) })

const { ok } = await ctx.waitForEvent("manager", approval, {
  timeout: "7d",
  notify: (token) => slack.askManager(token),
})
```

`notify` hands out a token that identifies this one wait. Whoever has it completes the event:

```ts
await client.events.complete(approval, token, { ok: true })
await client.events.fail(token, "The manager left the company")
```

Treat a token like a password: anyone who can call your client with it can complete the event.

## Other tasks

```ts
const mail = await ctx.call(sendEmail, { to: user.email }) // waits for its output
const run = await ctx.start(sendSurvey, { userId: user.id }) // doesn't wait
```

## Parallel work

```ts
const [mail, crmId] = await ctx.all("welcome", [
  (ctx) => ctx.call(sendEmail, { to: user.email }),
  (ctx) => ctx.step("crm", () => crm.add(user)),
])

const totals = await ctx.map("totals", shops, (shop, ctx) => ctx.step("sum", () => sumOrders(shop)), {
  concurrency: 10,
})
```

Each branch has to use the `ctx` it is given. If a branch fails, the others stop and its error is thrown. A bare
`Promise.all` around `ctx` calls throws an error, because their order could differ on replay.

## Schedules

```ts
export const report = task({
  id: "daily-report",
  schedule: { cron: "0 9 * * 1-5", timezone: "Europe/Berlin" },
  run: async (_, ctx) => {
    const day = ctx.run.scheduledAt ?? (await ctx.now())
    return ctx.step("build", () => buildReport(day))
  },
})
```

Cron has five fields: minute, hour, day of month, month, day of week. The timezone defaults to UTC. A task with input
also needs `schedule.input`: a value, or a function that gets `{ scheduledAt }`.

## Errors

A failed operation throws, and you can catch it:

```ts
import { EventTimeoutError, StepFailedError } from "portask"

try {
  await ctx.waitForEvent("manager", approval, { timeout: "7d" })
} catch (error) {
  if (!(error instanceof EventTimeoutError)) throw error
  await ctx.step("escalate", () => slack.escalate(user))
}
```

| Error                 | When                                                                             |
| --------------------- | -------------------------------------------------------------------------------- |
| `StepFailedError`     | A step used up its attempts. `cause` is its last error.                          |
| `TaskCallError`       | A task started with `ctx.call` did not complete. `cause` is why.                 |
| `EventTimeoutError`   | Nobody completed the event in time.                                              |
| `EventFailedError`    | The event was failed, or `notify` kept throwing.                                 |
| `ValidationError`     | An input or event payload did not match its schema.                              |
| `NonDeterminismError` | The task took [another path on replay](how-it-works.md).                         |
| `TaskUsageError`      | `ctx` was used in a way that can't be replayed, such as in a bare `Promise.all`. |

An error that a task doesn't catch fails its run. Runs are not retried as a whole, only their steps.

## Logs, time and IDs

```ts
ctx.log.info("Charged", { amount })
const now = await ctx.now()
const id = await ctx.uuid()
```

`ctx.log` writes each line once, even when the task is replayed. `ctx.now` and `ctx.uuid` give the same value on every
replay, unlike `Date.now()` and `crypto.randomUUID()`.

## The client

```ts
import type * as tasks from "./tasks"

const client = createClient<typeof tasks>(devServer())

const run = await client.trigger("resize-image", { url }, { idempotencyKey: url })
const result = await client.runs.wait(run, { timeout: "2m" })
await client.runs.cancel(run)
```

- `trigger` takes a task's ID or the task itself. Passing the task also checks the input before it is sent.
- With an `idempotencyKey`, a second trigger returns the first run. The same key with other input throws an
  `IdempotencyConflictError`.
- `runs.get` and `runs.wait` return a run whose `status` tells TypeScript what else it has: `output` when it is
  `"completed"`, `error` when it is `"failed"`, `"cancelled"` or `"timed-out"`.

## The command line

| Command                          |                                               |
| -------------------------------- | --------------------------------------------- |
| `portask init`                   | Adds a config file and a first task           |
| `portask dev`                    | Runs tasks on this machine, with a dashboard  |
| `portask trigger <task> [json]`  | Starts a task. `--wait` prints its output     |
| `portask runs [run-id]`          | Lists runs, or shows one. `--cancel` stops it |
| `portask deploy`                 | Deploys to AWS                                |
| `portask destroy --stage <name>` | Deletes a deployed stage                      |

`trigger` and `runs` talk to the dev server unless you pass `--stage`. Commands read `.env` in the project's root, and
variables you have already set win over it.

`portask dev` keeps its runs in `.portask/`, so they survive a restart. Delete that folder to start fresh.
