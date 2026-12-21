---
title: Trigger tasks
description: Start tasks from your app with a typed client, wait for results and cancel runs.
---

A client starts tasks from anywhere: an API route, a queue consumer or a script.

```ts title="src/app.ts"
import { aws } from "@portask/aws"
import { createClient, devServer } from "portask"
import type * as tasks from "./tasks"

export const client = createClient<typeof tasks>(
  process.env.NODE_ENV === "production" ? aws({ app: "shop", stage: "prod" }) : devServer(),
)
```

`import type` gives you the types without bundling any task code into your app. If your tasks are in several files,
re-export them from one, for example `src/tasks/index.ts`.

## Start a run

```ts
const run = await client.trigger("resize-image", { url: "https://example.com/cat.png" })
```

The task ID, the input and later the output are typed. `trigger` returns as soon as the platform has accepted the run.
The handle is plain data, so you can store `run.id` in your database.

Passing the task itself instead of its ID also checks the input against its schema before anything is sent. That needs a
normal import, so the task's code is bundled with your app.

```ts
import { resize } from "./tasks/resize"

await client.trigger(resize, { url: "https://example.com/cat.png" })
```

## Start it only once

```ts
await client.trigger("onboard-user", { userId: "u1" }, { idempotencyKey: "u1" })
```

A second trigger with the same key returns the first run. The same key with a different input throws an
`IdempotencyConflictError`. A key belongs to one task in one stage. AWS remembers it for as long as it keeps the run: until
[`retentionDays`](/portask/reference/aws/) after the run has ended.

Use a key whenever the caller might retry, such as in a webhook handler. An order ID or the webhook's own event ID works
well.

## Look at a run

```ts
const run = await client.trigger("resize-image", { url })

const now = await client.runs.get(run)
const done = await client.runs.wait(run, { timeout: "2m" })

if (done.status === "completed") {
  console.log(done.output.key)
} else {
  console.error(done.status, done.error.message)
}
```

`status` is `"running"`, `"completed"`, `"failed"`, `"cancelled"` or `"timed-out"`, and TypeScript knows what else is there
for each. `wait` polls once a second. It suits scripts and short tasks. A web request shouldn't wait for a task: return the
run's ID and look it up later.

## Cancel a run

```ts
await client.runs.cancel(run)
```

A step that is in progress may still finish, but nothing starts after it. Tasks that the run called keep going, so cancel
them too if you need to.

## Complete an event

```ts
await client.events.complete("approval", token, { ok: true })
await client.events.fail(token, "The manager left the company")
```

See [Waiting for events](/portask/write/waiting/#events).

## Which permissions it needs

On AWS the client uses your app's own credentials. [Permissions](/portask/operate/permissions/#for-your-app) has a policy
to copy.
