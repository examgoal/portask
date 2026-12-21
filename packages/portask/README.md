# portask

Typed, durable background tasks for TypeScript. Write a task once, run it on your own cloud account.

```ts
import { event, task } from "portask"
import { z } from "zod"

export const approval = event({ id: "approval", schema: z.object({ ok: z.boolean() }) })

export const onboard = task({
  id: "onboard-user",
  input: z.object({ userId: z.string() }),
  run: async ({ userId }, ctx) => {
    const user = await ctx.step("load user", () => db.users.get(userId))

    await ctx.sleep("cool off", "3d") // costs nothing while it waits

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

portask is new and has no production use behind it. See [what has been tested on AWS](https://github.com/examgoal/portask/blob/main/docs/deploy-aws.md#what-has-been-tested).

## Get started

You need Node 22.13 or newer.

```sh
npm install portask @portask/aws
npm install -D @portask/cli
npx portask init
npx portask dev
```

`portask dev` runs your tasks on your machine and shows them in a dashboard. `npx portask deploy` puts them on AWS Lambda.

## Learn more

- [Guide](https://github.com/examgoal/portask/blob/main/docs/guide.md): steps, retries, events, schedules, parallel work, errors and the client
- [How it works](https://github.com/examgoal/portask/blob/main/docs/how-it-works.md): replay, and why side effects belong in `ctx.step`
- [Testing](https://github.com/examgoal/portask/blob/main/docs/testing.md): test week-long tasks in milliseconds
- [Deploying to AWS](https://github.com/examgoal/portask/blob/main/docs/deploy-aws.md): settings, permissions and limits
- [Writing an adapter](https://github.com/examgoal/portask/blob/main/docs/adapters.md): bring portask to another platform

## License

MIT
