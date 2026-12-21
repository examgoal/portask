# portask

Typed serverless functions and durable tasks for TypeScript. Write endpoints, queues, topics and background tasks once, run them
on your laptop, and deploy them to your own cloud account.

**[Documentation](https://examgoal.github.io/portask/)** · [Quickstart](https://examgoal.github.io/portask/start/quickstart/) ·
[Recipes](https://examgoal.github.io/portask/recipes/approval/) · [For AI agents](https://examgoal.github.io/portask/project/ai-agents/)

```ts
import { http, queue, task } from "portask"
import { z } from "zod"

// An ordinary function behind API Gateway
export const signUp = http({
  id: "sign-up",
  route: "POST /signups",
  body: z.object({ userId: z.string() }),
  run: async ({ body }, ctx) => {
    await ctx.send(drawAvatar, { userId: body.userId }) // goes to SQS
    const run = await ctx.start(onboard, body, { idempotencyKey: body.userId })
    return Response.json({ runId: run.id }, { status: 202 })
  },
})

// An SQS queue, with its retries and dead letter queue
export const drawAvatar = queue({
  id: "draw-avatar",
  schema: z.object({ userId: z.string() }),
  concurrency: 5,
  run: async ({ userId }, ctx) => ctx.log.info("Drawing", { userId }),
})

// A durable task: it records its steps and can wait for days
export const onboard = task({
  id: "onboard-user",
  input: z.object({ userId: z.string() }),
  run: async ({ userId }, ctx) => {
    const user = await ctx.step("load user", () => db.users.get(userId))
    await ctx.sleep("cool off", "3d") // no compute runs while it waits
    await ctx.step("welcome", () => mailer.send(user.email))
  },
})
```

- **Functions for everything.** `http` for API Gateway, `subscribe` for SNS, `queue` for SQS, and `fn` for schedules, direct calls and
  events of S3 or EventBridge. The deploy sets up both the Lambda function and what calls it.
- **Durable tasks.** Finished steps are recorded. After a crash, a deploy or a week of sleep, a task continues where it was.
- **Typed end to end.** Path parameters, bodies, messages, inputs and outputs are checked in your editor, with no code generation.
- **Nothing to host.** Everything runs on the cloud's own services. There is no portask server or database.
- **The same on your laptop.** `portask dev` serves endpoints, delivers messages with retries and replays tasks, with a dashboard.
- **Portable.** AWS Lambda works today, and Cloudflare is next. Only triggers for AWS events tie your code to AWS.

> [!WARNING]
> portask is new, and we don't know of anyone who runs it in production yet. See
> [what has been tested](https://examgoal.github.io/portask/project/status/) before you rely on it.

## Get started

You need Node 22.13 or newer.

```sh
npm install portask @portask/aws
npm install -D @portask/cli
npx portask init
npx portask dev
```

Try the example endpoint and task from another terminal, or from the dashboard at <http://127.0.0.1:4400>:

```sh
curl http://127.0.0.1:4401/hello/world
npx portask trigger hello '{"name":"world"}' --wait
```

## Use it from your app

```ts
import { aws } from "@portask/aws"
import { createClient } from "portask"
import type * as functions from "./functions" // types only, so none of this code ends up in your app
import type * as tasks from "./tasks"

const client = createClient<typeof tasks & typeof functions>(aws({ app: "shop", stage: "prod" }))

const run = await client.trigger("onboard-user", { userId: "u1" }, { idempotencyKey: "u1" })

const result = await client.runs.get(run)
if (result.status === "completed") console.log(result.output.status) // "onboarded" | "rejected"

await client.publish("order-paid", { orderId: "7" }) // to a topic
await client.send("make-thumbnail", { url }) // to a queue
const { text } = await client.call("convert", { html: "<b>Hi</b>" }) // a plain function
```

Use `devServer()` from `portask` instead of `aws(...)` to reach `portask dev`.

## Deploy

```sh
npx portask deploy --stage prod --dry-run   # shows what would change
npx portask deploy --stage prod
```

Each task and function becomes one Lambda function in your account, together with the API, topics, queues, rules and schedules that
call it. Runs of tasks that have started finish on the version they started with.

Endpoints are **open to everyone** unless [your code checks who is calling](https://examgoal.github.io/portask/recipes/protect-endpoint/).

## The one rule for tasks

Functions run once from start to end. A task is re-run from the top each time it resumes, and finished steps return their recorded result. So **anything with
a side effect, or that gives a different answer each time, goes in `ctx.step`**. [How it works](https://examgoal.github.io/portask/start/how-it-works/)
explains why and what to look out for.

## Teach your AI agent

portask comes with [skills](https://examgoal.github.io/portask/project/ai-agents/) that teach coding agents how to write functions and durable tasks:

```sh
npx skills add examgoal/portask
```

In Claude Code: `/plugin install portask --marketplace examgoal/portask`

## Learn more

- [Functions or tasks?](https://examgoal.github.io/portask/functions/overview/) Then [HTTP
endpoints](https://examgoal.github.io/portask/functions/http/), [topics](https://examgoal.github.io/portask/functions/topics/),
  [queues](https://examgoal.github.io/portask/functions/queues/) and [AWS
events](https://examgoal.github.io/portask/functions/events/)
- [Write tasks](https://examgoal.github.io/portask/write/tasks/): steps, retries, events, schedules, parallel work and errors
- [Test them](https://examgoal.github.io/portask/write/testing/): week-long tasks in milliseconds
- [Run in production](https://examgoal.github.io/portask/operate/deploy/): deploys, permissions, alerts, limits and a
  [checklist](https://examgoal.github.io/portask/operate/checklist/)
- [Reference](https://examgoal.github.io/portask/reference/task/)
- [Write an adapter](https://examgoal.github.io/portask/project/adapters/): bring portask to another platform
- [Example project](examples/basic)

| Package                        | What it is                                                    |
| ------------------------------ | ------------------------------------------------------------- |
| [`portask`](packages/portask)  | Functions, tasks, the client, the local engine and test tools |
| [`@portask/aws`](packages/aws) | AWS Lambda runtime, client, deployer and event triggers       |
| [`@portask/cli`](packages/cli) | The `portask` command and the local dashboard                 |

## Not there yet

Cloudflare Workers, your own domain for endpoints, a dashboard for deployed tasks, and limits on how many runs of a task are active
at once. The
[status page](https://examgoal.github.io/portask/project/status/) has the details. [Contributions](CONTRIBUTING.md) are welcome.

## License

[MIT](LICENSE)
