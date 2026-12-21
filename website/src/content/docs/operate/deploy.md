---
title: Deploy to AWS
description: What portask deploy creates, how updates and rollbacks work, and how to remove things again.
---

```sh
npx portask deploy --stage prod --region eu-west-1 --dry-run
npx portask deploy --stage prod --region eu-west-1
```

`--dry-run` prints the plan and changes nothing. Without `--stage` you deploy the stage `dev`. Credentials and the default
region come from the same places as for the AWS CLI, such as `AWS_PROFILE` or `aws sso login`.

A **stage** is a separate copy of your app, such as `dev`, `prod` or `pr-42`. Stages share nothing.

## What it creates

For an app `shop` and a stage `prod`:

| Resource                                           | Name                                    |
| -------------------------------------------------- | --------------------------------------- |
| One Lambda function per task and function, with an alias `live` | `shop_prod_<id>`            |
| One IAM role                                       | `shop_prod_<region>`                    |
| A schedule for each one that has it                | group `shop_prod`, named after the ID   |
| A log group for each                               | `/aws/lambda/shop_prod_<id>`            |
| One HTTP API, if you have [endpoints](/portask/functions/http/) | `shop_prod`                |
| An SNS topic per [topic](/portask/functions/topics/) | `shop_prod_<id>`                      |
| Two SQS queues per [queue](/portask/functions/queues/) | `shop_prod_<id>` and `shop_prod_<id>-dead` |
| An EventBridge rule per [S3 or EventBridge trigger](/portask/functions/events/#react-to-aws-events) | `shop_prod_<id>` |

There is no state file. A deploy compares your project with what exists in the account and changes only what differs. It
refuses to touch something that has the right name but was not made by portask.

## Updates

A deploy publishes a new version of each changed function, then moves the `live` alias to it. New runs start on the new
version. Active runs finish on the one they started with, so [changing a task](/portask/write/changing-tasks/) is safe.

If a deploy fails halfway, what is done stays done and the rest stays as it was. Fix the cause and deploy again. Two deploys
of the same stage at the same moment are noticed, and one of them stops with an error.

Lambda keeps a copy of the code for every version, and all functions in an account and region share one storage limit. When
a deploy updates a task, it also deletes versions of it that were replaced more than a day ago and have no runs left,
finished ones included.

## Roll back

Check out the commit you want and deploy it:

```sh
git checkout v1.4.0
npx portask deploy --stage prod
```

Runs that started on the bad version stay on it. Cancel them with `portask runs <run-id> --stage prod --cancel`.

## Remove a task or function

Delete its code and deploy. Its schedule, route or subscription goes at once. The Lambda function stays, so that active runs can
finish and a queue's last messages are worked off. The deploy lists it as "no longer in the project". When nothing is left to do,
delete it:

```sh
npx portask deploy --stage prod --prune
```

`--prune` stops runs that are still active, and deletes queues with the messages in them. When a stage's last endpoint goes, its
API goes too, and a new one will have another address.

## Remove a stage

```sh
npx portask destroy --stage pr-42
```

This stops active runs and deletes everything except the log groups, including queues and the address of your endpoints. AWS can take a few minutes to finish deleting the
functions, and you can't deploy the same tasks to that stage until it has.

## Settings

Set defaults in `portask.config.ts`. A task or function can override each of them:

```ts title="portask.config.ts"
import type {} from "@portask/aws" // types the "aws" settings
import { defineConfig } from "portask"

export default defineConfig({
  app: "shop",
  env: ["DATABASE_URL"],
  platform: { aws: { memory: 512, retentionDays: 30 } },
})
```

[AWS settings](/portask/reference/aws/) lists them all.

## What gets bundled

Each Lambda function gets one JavaScript file with your code and the packages it uses. Two kinds of package don't work:

- packages with native code, meaning `.node` files, such as `sharp`
- packages that read other files from their own folder at run time

`portask dev` runs with your installed packages and won't notice, so try such a package on a test stage first.
