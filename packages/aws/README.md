# @portask/aws

Runs [portask](https://examgoal.github.io/portask/) functions and durable tasks on AWS Lambda, behind API Gateway, SNS, SQS and
EventBridge. It contains the Lambda runtime, the client, the deployer and triggers for AWS events.

```sh
npm install portask @portask/aws
```

Use what you deployed from your app:

```ts
import { aws } from "@portask/aws"
import { createClient } from "portask"
import type * as tasks from "./tasks"

const client = createClient<typeof tasks>(aws({ app: "shop", stage: "prod" }))
await client.trigger("onboard-user", { userId: "u1" })
```

Start a function when something happens in AWS:

```ts
import { s3 } from "@portask/aws/events"
import { fn } from "portask"

export const onUpload = fn({
  id: "on-upload",
  on: s3({ bucket: "shop-photos", prefix: "uploads/" }),
  run: async ({ key }, ctx) => ctx.log.info("New photo", { key }),
})
```

To deploy, use the `portask` command from [`@portask/cli`](https://www.npmjs.com/package/@portask/cli).

[Deploy to AWS](https://examgoal.github.io/portask/operate/deploy/) explains what gets created. There are pages for
[settings](https://examgoal.github.io/portask/reference/aws/), [permissions](https://examgoal.github.io/portask/operate/permissions/) and
[limits and cost](https://examgoal.github.io/portask/operate/limits/), and a list of [what has been tested](https://examgoal.github.io/portask/project/status/).

## License

MIT
