---
title: The client
description: Start tasks, call functions and send messages from your app, with types from your definitions.
---

A client starts tasks, calls functions and sends messages from anywhere: an API route, a server or a script.

```ts title="src/app.ts"
import { aws } from "@portask/aws"
import { createClient, devServer } from "portask"
import type * as tasks from "./tasks"

export const client = createClient<typeof tasks>(
  process.env.NODE_ENV === "production" ? aws({ app: "shop", stage: "prod" }) : devServer(),
)
```

`import type` gives you the types without bundling any task code into your app. If your tasks are in several files,
re-export them from one, for example `src/tasks/index.ts`. To add another module, join the types:
`createClient<typeof tasks & typeof functions>(…)`.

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

## Topics, queues and functions

```ts
await client.publish("order-paid", { orderId: "7" }) // to every subscriber of the topic
await client.send("make-thumbnail", { url }, { delay: "5m" }) // to the queue
const { text } = await client.call("convert", { html: "<b>Hi</b>" }) // waits for the result
```

`publish` and `send` return once AWS has the message. Pass the topic or queue itself instead of its ID to check the message
first. Endpoints need no client: send them a request.

[Topics](/portask/functions/topics/), [queues](/portask/functions/queues/) and
[plain functions](/portask/functions/events/#call-it-from-your-app) have pages of their own.

## Which permissions it needs

On AWS the client uses your app's own credentials. [Permissions](/portask/operate/permissions/#for-your-app) has a policy
to copy.
