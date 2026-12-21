# @portask/aws

Runs [portask](https://examgoal.github.io/portask/) tasks on AWS Lambda durable functions. It contains the Lambda runtime, the client and the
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

[Deploy to AWS](https://examgoal.github.io/portask/operate/deploy/) explains what gets created. There are pages for
[settings](https://examgoal.github.io/portask/reference/aws/), [permissions](https://examgoal.github.io/portask/operate/permissions/) and
[limits and cost](https://examgoal.github.io/portask/operate/limits/), and a list of [what has been tested](https://examgoal.github.io/portask/project/status/).

## License

MIT
