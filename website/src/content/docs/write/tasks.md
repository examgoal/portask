---
title: Tasks
description: Define a task, its input and its settings.
---

A task is durable: it records its steps, can wait for days and continues after a crash. For short work that can start again from
the beginning, an ordinary [function](/portask/functions/overview/) is enough.

```ts title="src/tasks/resize.ts"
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

Export every task from a file that matches `tasks` in
[`portask.config.ts`](/portask/reference/configuration/). The default is `src/tasks/**/*.ts`.

| Option        | Meaning                                                                                   |
| ------------- | ----------------------------------------------------------------------------------------- |
| `id`          | Names the task everywhere. Up to 64 letters, digits, `-` and `_`, starting with a letter. |
| `input`       | A schema for the input. See below.                                                        |
| `retry`       | Default for the task's steps. See [Retries](/portask/write/steps/#retries).               |
| `maxDuration` | Fails a run that takes longer, waits included. Default `"30d"`, at most `"366d"`.         |
| `schedule`    | Runs the task on a [schedule](/portask/write/schedules/).                                 |
| `onFailure`   | Called when a run has [failed](/portask/write/errors/#hear-about-failed-runs).            |
| `platform`    | Settings for one platform, such as `{ aws: { memory: 1024 } }`.                           |

:::caution
Treat `id` as permanent. Changing it makes a new task and leaves the old one deployed until you
[prune](/portask/operate/deploy/#remove-a-task-or-function) it.
:::

## Input

`input` takes a schema from any [Standard Schema](https://standardschema.dev) library, such as Zod, Valibot or ArkType. The
input is parsed once, when the run starts, so defaults and transforms apply. An input that doesn't match fails the run with a
`ValidationError`.

Leave `input` out for a task that takes none. For a type without a check at run time, use `unchecked`:

```ts
import { task, unchecked } from "portask"

export const greet = task({
  id: "greet",
  input: unchecked<{ name: string }>(),
  run: async ({ name }) => `Hello, ${name}!`,
})
```

## Call other tasks

```ts
const mail = await ctx.call(sendEmail, { to: user.email }) // waits for its output
const run = await ctx.start(sendSurvey, { userId: user.id }) // doesn't wait
```

`ctx.call` suspends until the other task ends, and throws a `TaskCallError` if it didn't complete. Each task has its own
memory, retries and time limit, so split off a part that needs different ones. Cancelling a run doesn't cancel the tasks it
called.

## Logs, time and IDs

```ts
ctx.log.info("Charged", { amount })
const now = await ctx.now()
const id = await ctx.uuid()
```

`ctx.log` writes each line once, even when the task is replayed. `ctx.now` and `ctx.uuid` give the same value on every
replay, unlike `Date.now()` and `crypto.randomUUID()`.
