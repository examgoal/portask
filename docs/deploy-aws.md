# Deploying to AWS

> [!NOTE]
> This is new. See [what has been tested](#what-has-been-tested) before you rely on it.

```sh
npx portask deploy --stage prod --region eu-west-1 --dry-run
npx portask deploy --stage prod --region eu-west-1
```

Without `--stage` you deploy the stage `dev`. Without `--region`, and for credentials, portask uses the same settings as
the AWS CLI.

## What it creates

For an app `shop` and a stage `prod`:

| Resource                                           | Name                                    |
| -------------------------------------------------- | --------------------------------------- |
| One Lambda function per task, with an alias `live` | `shop_prod_<task>`                      |
| One IAM role                                       | `shop_prod_<region>`                    |
| A schedule for each scheduled task                 | group `shop_prod`, named after the task |

All of them are tagged, and there is no state file. A deploy compares your project with what exists and changes only
what differs. It refuses to touch a function or role that has the right name but was not made by portask.

- **Updates** publish a new version and move the `live` alias to it. Active runs finish on their old version.
- **Tasks you delete** stay deployed, so that active runs can finish. Their schedules stop at once. Remove them with
  `--prune`, which also stops their active runs.
- **`portask destroy --stage prod`** stops active runs and deletes all of it. Log groups stay in CloudWatch. AWS takes a
  minute or two to finish deleting the functions, and you can't deploy the same tasks again until it has.

## Settings

Defaults go in `portask.config.ts`, and a task can override them:

```ts
import type {} from "@portask/aws" // types the "aws" settings
import { defineConfig } from "portask"

export default defineConfig({
  app: "shop",
  env: ["DATABASE_URL"],
  platform: { aws: { memory: 512, retentionDays: 30 } },
})
```

| Setting         | Default   |                                                               |
| --------------- | --------- | ------------------------------------------------------------- |
| `memory`        | `512`     | MB. CPU grows with it                                         |
| `timeout`       | `300`     | Seconds, up to 900, for one stretch of work between waits     |
| `architecture`  | `"arm64"` | or `"x86_64"`                                                 |
| `retentionDays` | `14`      | How long finished runs and idempotency keys are kept, 1 to 90 |
| `environment`   |           | Extra variables for a task                                    |
| `policies`      |           | ARNs of managed policies for the shared role                  |
| `role`          |           | ARN of your own role, instead of the shared one               |
| `vpc`           |           | `{ subnetIds, securityGroupIds }`                             |

`env` lists variables to copy from your shell or `.env` to every function. Lambda stores them encrypted, but anyone who
may read the function's configuration can see them. For secrets, consider reading them from Secrets Manager in a step.
Don't return a secret from a step, because results are recorded.

`policies` apply to every task that uses the shared role.

## Permissions

To deploy, you need:

- `lambda`: create, read, update, delete, list and tag functions, publish versions, and manage aliases. Deleting tasks
  also needs `lambda:ListDurableExecutionsByFunction` and `lambda:StopDurableExecution`
- `iam`: create, read, update and delete the role and its policies, and `iam:PassRole` for it
- `scheduler`: create, read, update and delete schedules and schedule groups
- `sts:GetCallerIdentity`

An app that uses the client needs, on `function:<app>_<stage>_*`:

- `lambda:InvokeFunction` to trigger tasks, and `lambda:GetDurableExecution` if you use idempotency keys
- `lambda:ListDurableExecutionsByFunction` and `lambda:GetDurableExecution` to look up runs
- `lambda:StopDurableExecution` to cancel them
- `lambda:SendDurableExecutionCallbackSuccess` and `lambda:SendDurableExecutionCallbackFailure` for events

## Limits

- An input, step result, event payload or output can be up to 1 MB.
- A run can have up to 30,000 operations and take up to 366 days.
- A step has to finish within `timeout`, so within 15 minutes.
- A new run takes about a second to show up in AWS's lookups. If an idempotency key is reused with other input within that
  second, you may get the first run back instead of an `IdempotencyConflictError`.
- AWS starts a schedule at least once, so on rare occasions a scheduled task can run twice.
- AWS cron can't restrict the day of the month and the day of the week together. A deploy says so if a task tries.
- Durability can only be set when a Lambda function is created. If a function with a task's name exists without it, the
  deploy stops and explains.

## What has been tested

In December 2026 an app was deployed to a real account in `ap-south-1`, exercised, redeployed and destroyed. This
worked:

- steps, retries, sleeps, events, `ctx.call`, `ctx.start` and `ctx.map`, and a task that calls itself
- schedules, which start a task directly
- typed errors, cancelling, `maxDuration` and idempotency keys
- a redeploy during a sleep: the run finished on the version it started with, and could still be looked up
- repeated deploys without changes, `--prune`, and `destroy` with a run in progress

The runtime also passes portask's conformance suite on AWS's local simulator, and the deployer has tests against a fake
AWS API.

These have **not** been tried on a real account: `vpc`, `role`, `policies`, `x86_64`, the China and GovCloud partitions,
runs that last for days, and heavy load. If you try one, please [report what you find](../CONTRIBUTING.md).
