# portask

Typed serverless functions and durable tasks for TypeScript. Write endpoints, queues, topics and background tasks once, run them
on your laptop, and deploy them to your own cloud account.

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

portask is new. See [what has been tested](https://examgoal.github.io/portask/project/status/) before you rely on it.

## Get started

You need Node 22.13 or newer.

```sh
npm install portask @portask/aws
npm install -D @portask/cli
npx portask init
npx portask dev
```

`portask dev` runs your functions and tasks on your machine and shows them in a dashboard. `npx portask deploy` puts them on AWS.

## Learn more

- [Documentation](https://examgoal.github.io/portask/)
- [Functions or tasks?](https://examgoal.github.io/portask/functions/overview/)
- [How tasks work](https://examgoal.github.io/portask/start/how-it-works/): replay, and why side effects belong in `ctx.step`
- [Production checklist](https://examgoal.github.io/portask/operate/checklist/)
- [Skills for AI agents](https://examgoal.github.io/portask/project/ai-agents/), also in this package's `skills` folder

## License

MIT
