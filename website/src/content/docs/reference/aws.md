---
title: AWS settings
description: Settings for the Lambda function of a task or function.
---

Set them for everything in [`portask.config.ts`](/portask/reference/configuration/), or for one task or function:

```ts
import type {} from "@portask/aws" // types the "aws" settings
import { task } from "portask"

export const render = task({
  id: "render-video",
  platform: { aws: { memory: 4096, timeout: 900 } },
  run: async () => {},
})
```

Its own settings override the config's one by one.

| Setting            | Default   |                                                                                                        |
| ------------------ | --------- | ------------------------------------------------------------------------------------------------------ |
| `memory`           | `512`     | MB, 128 to 10,240. CPU grows with it                                                                   |
| `timeout`          | `300`     | Seconds, up to 900. For a task it covers one stretch of work between waits, not the whole run          |
| `architecture`     | `"arm64"` | or `"x86_64"`                                                                                          |
| `retentionDays`    | `14`      | Only for tasks. How long finished runs can be looked up and idempotency keys are remembered, 1 to 90 days                   |
| `logRetentionDays` | `30`      | How long CloudWatch keeps logs. `false` leaves the log group's own setting alone                       |
| `deadLetterArn`    |           | ARN of an SQS queue or SNS topic for runs and events that failed or never started. With a schedule it has to be a queue |
| `environment`      |           | [Extra variables](/portask/operate/secrets/) for the function                                          |
| `policies`         |           | ARNs of managed policies to add to the [shared role](/portask/operate/permissions/#for-your-tasks-and-functions)     |
| `role`             |           | ARN of [your own role](/portask/operate/permissions/#bring-your-own-role), instead of the shared one   |
| `vpc`              |           | `{ subnetIds, securityGroupIds }`, to reach private resources                                          |

`timeout` has other defaults for functions: `60`, and `30` for `http`, where that is also the most. A `queue` keeps its failed
messages by itself and doesn't use `deadLetterArn`.

CloudWatch accepts 1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288 or 3653
as `logRetentionDays`.

In a VPC, a function only reaches the internet and AWS's own APIs through a NAT gateway or VPC endpoints that you set up.

Functions run on Node.js 24.

## How portask maps to AWS

| portask              | AWS                                                                   |
| -------------------- | --------------------------------------------------------------------- |
| task                 | Lambda function with durable execution turned on, and an alias `live` |
| run                  | durable execution                                                     |
| `ctx.step`           | step                                                                  |
| `ctx.sleep`          | wait                                                                  |
| `ctx.waitForEvent`   | callback. The token is the callback ID                                |
| `ctx.call`           | durable invoke                                                        |
| `ctx.all`, `ctx.map` | parallel                                                              |
| `schedule`           | EventBridge Scheduler schedule                                        |
| `http`               | Lambda function, and a route of the stage's API Gateway HTTP API      |
| `topic`, `subscribe` | SNS topic, and a Lambda function that is subscribed to it             |
| `queue`              | SQS queue, its dead letter queue and a Lambda function                |
| `fn` with `on`       | Lambda function with an EventBridge rule, subscription or queue trigger |

Durability can only be set when a function is created. If you turn a function into a task under the same ID, or the other way
round, the deploy stops and explains.

## Start a task without the client

Anything that can invoke a Lambda function asynchronously can start a task. Point it at the function's `live` alias. The event
that is sent becomes the task's input.

For events of AWS services, an [`fn` with `on`](/portask/functions/events/#react-to-aws-events) that starts the task is easier: it
sets up the connection too.
