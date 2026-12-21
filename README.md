# portask

Typed, durable background tasks for TypeScript. Write a task once, run it on your own cloud account.

**[Documentation](https://examgoal.github.io/portask/)** · [Quickstart](https://examgoal.github.io/portask/start/quickstart/) ·
[Recipes](https://examgoal.github.io/portask/recipes/approval/) · [For AI agents](https://examgoal.github.io/portask/project/ai-agents/)

```ts
import { event, task } from "portask"
import { z } from "zod"

export const approval = event({ id: "approval", schema: z.object({ ok: z.boolean() }) })

export const onboard = task({
  id: "onboard-user",
  input: z.object({ userId: z.string() }),
  run: async ({ userId }, ctx) => {
    const user = await ctx.step("load user", () => db.users.get(userId))

    await ctx.sleep("cool off", "3d") // no compute runs while it waits

    const { ok } = await ctx.waitForEvent("manager", approval, {
      timeout: "7d",
      notify: (token) => slack.askManager(user, token),
    })
    if (!ok) return { status: "rejected" as const }

    const mail = await ctx.call(sendEmail, { to: user.email })
    return { status: "onboarded" as const, mailId: mail.id }
  },
})
```

- **Durable.** Finished steps are recorded. After a crash, a deploy or a week of sleep, a task continues where it was.
- **Typed end to end.** Task IDs, inputs, outputs and event payloads are checked in your editor, with no code generation.
- **Nothing to host.** Tasks run on the cloud's own durable functions. There is no portask server or database.
- **The same on your laptop.** `portask dev` replays tasks the way production does, so mistakes show up early.
- **Portable.** Tasks don't import anything from a cloud. AWS Lambda works today, and Cloudflare Workflows is next.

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

Start the example task from another terminal, or from the dashboard at <http://127.0.0.1:4400>:

```sh
npx portask trigger hello '{"name":"world"}' --wait
```

## Trigger tasks from your app

```ts
import { aws } from "@portask/aws"
import { createClient } from "portask"
import type * as tasks from "./tasks" // types only, so no task code ends up in your app

const client = createClient<typeof tasks>(aws({ app: "shop", stage: "prod" }))

const run = await client.trigger("onboard-user", { userId: "u1" }, { idempotencyKey: "u1" })

const result = await client.runs.get(run)
if (result.status === "completed") console.log(result.output.status) // "onboarded" | "rejected"
```

Use `devServer()` from `portask` instead of `aws(...)` to reach `portask dev`.

## Deploy

```sh
npx portask deploy --stage prod --dry-run   # shows what would change
npx portask deploy --stage prod
```

Each task becomes one Lambda function in your account. Runs that have started finish on the version they started with.

## The one rule

A task is re-run from the top each time it resumes, and finished steps return their recorded result. So **anything with
a side effect, or that gives a different answer each time, goes in `ctx.step`**. [How it works](https://examgoal.github.io/portask/start/how-it-works/)
explains why and what to look out for.

## Teach your AI agent

portask comes with [skills](https://examgoal.github.io/portask/project/ai-agents/) that teach coding agents the rules of durable tasks:

```sh
npx skills add examgoal/portask
```

In Claude Code: `/plugin install portask --marketplace examgoal/portask`

## Learn more

- [Write tasks](https://examgoal.github.io/portask/write/tasks/): steps, retries, events, schedules, parallel work and errors
- [Test them](https://examgoal.github.io/portask/write/testing/): week-long tasks in milliseconds
- [Run in production](https://examgoal.github.io/portask/operate/deploy/): deploys, permissions, alerts, limits and a
  [checklist](https://examgoal.github.io/portask/operate/checklist/)
- [Reference](https://examgoal.github.io/portask/reference/task/)
- [Write an adapter](https://examgoal.github.io/portask/project/adapters/): bring portask to another platform
- [Example project](examples/basic)

| Package                        | What it is                                                 |
| ------------------------------ | ---------------------------------------------------------- |
| [`portask`](packages/portask)  | Tasks, events, the client, the local engine and test tools |
| [`@portask/aws`](packages/aws) | AWS Lambda runtime, client and deployer                    |
| [`@portask/cli`](packages/cli) | The `portask` command and the local dashboard              |

## Not there yet

Cloudflare Workers, a dashboard for deployed tasks, and limits on how many runs of a task are active at once. The
[status page](https://examgoal.github.io/portask/project/status/) has the details. [Contributions](CONTRIBUTING.md) are welcome.

## License

[MIT](LICENSE)
