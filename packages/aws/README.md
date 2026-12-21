# @portask/aws

Runs [portask](https://github.com/examgoal/portask#readme) tasks on AWS Lambda durable functions. It contains the Lambda runtime, the client and the
deployer.

```sh
npm install portask @portask/aws
```

Trigger a deployed task from your app:

```ts
import { aws } from "@portask/aws"
import { createClient } from "portask"
import type * as tasks from "./tasks"

const client = createClient<typeof tasks>(aws({ app: "shop", stage: "prod" }))
await client.trigger("onboard-user", { userId: "u1" })
```

To deploy, use the `portask` command from [`@portask/cli`](https://www.npmjs.com/package/@portask/cli).

See [Deploying to AWS](https://github.com/examgoal/portask/blob/main/docs/deploy-aws.md) for settings, permissions, limits and
[what has been tested](https://github.com/examgoal/portask/blob/main/docs/deploy-aws.md#what-has-been-tested).

## License

MIT
