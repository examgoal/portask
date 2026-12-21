# How it works

## Replay

A task that sleeps for three days doesn't keep a process around for three days. When a run has to wait, its process
ends. When the wait is over, the platform calls the function again **from the top**, and `ctx` returns the recorded
results of everything that has already finished:

|                               | First call                         | Second call, after the sleep |
| ----------------------------- | ---------------------------------- | ---------------------------- |
| `ctx.step("load user", …)`    | runs, records the user             | returns the recorded user    |
| `ctx.sleep("cool off", "3d")` | records the wake-up time and stops | returns at once              |
| `ctx.step("send mail", …)`    |                                    | runs                         |

This is how AWS Lambda durable functions work, and Cloudflare Workflows too. portask gives both the same typed API.
`portask dev` and the test runner replay in the same way.

## Rules

Code **outside** `ctx` calls runs again on every replay, so it has to do the same thing each time.

**Put side effects in steps.** Otherwise they happen once per replay.

```ts
// Wrong: inserts a row every time the task resumes
await db.orders.insert(order)

// Right
await ctx.step("save order", () => db.orders.insert(order))
```

**Put changing values in steps.** That covers the clock, random numbers, environment lookups and anything read from a
network or database.

```ts
// Wrong: may take another branch on replay
if (Math.random() < 0.5) await ctx.sleep("pause", "1h")

// Right
const pause = await ctx.step("flip a coin", () => Math.random() < 0.5)
if (pause) await ctx.sleep("pause", "1h")
```

`ctx.now()` and `ctx.uuid()` are shorthands for the common cases.

**Pass data out of a step by returning it.** On replay the step's function doesn't run, so a variable it assigns stays
empty.

```ts
// Wrong: user is undefined after a replay
let user
await ctx.step("load", async () => {
  user = await db.users.get(id)
})

// Right
const user = await ctx.step("load", () => db.users.get(id))
```

**Use `ctx.all` and `ctx.map` for parallel work.** With a bare `Promise.all`, the order of operations could change
between replays, so portask throws an error.

Branches that depend only on the input or on recorded results are fine, and so are loops.

If a replay asks for a different operation than the one on record, the run fails with a `NonDeterminismError` that names
both. That is better than continuing with the wrong data.

## Changing a task while runs are active

On AWS a run stays on the version it started with, so a deploy never changes the path of an active run.

`portask dev` always uses your latest code. If you reorder a task's steps while one of its runs is waiting, that run
fails with a `NonDeterminismError`. Start a new one.

## At least once

A step's result is recorded after it finishes. If the machine stops in between, the step runs again. Make steps safe to
repeat, for example by passing on the `idempotencyKey` they receive.
