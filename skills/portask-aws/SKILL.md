---
name: portask-aws
description: Deploy, configure, watch and debug portask tasks on AWS Lambda. Use when the user wants to deploy or destroy a portask stage, set up CI deploys, IAM permissions, environment variables, alerts or limits for portask tasks, or find out why a deployed run failed. Says which commands change the user's AWS account and need their consent.
license: MIT
---

# portask on AWS

`portask deploy` turns each task into a Lambda durable function in the user's own account. There is no portask server and no
state file.

## What needs consent

These change the user's AWS account. Run them only when the user asked for exactly that, with the stage they named:

- `npx portask deploy` creates and updates functions, a role and schedules
- `npx portask deploy --prune` also deletes tasks that left the project, and stops their runs
- `npx portask destroy --stage <name>` stops all runs of a stage and deletes it, with its run history
- `npx portask trigger … --stage <name>` and `npx portask runs <id> --stage <name> --cancel` act on real data

Never add `--yes` on your own. If a command asks for a confirmation, let the user answer it.

These only read: `npx portask deploy --stage <name> --dry-run`, `npx portask destroy --stage <name> --dry-run`,
`npx portask runs --stage <name>`, `aws sts get-caller-identity`.

## Deploy

1. Type-check and run the tests.
2. Show the plan: `npx portask deploy --stage <name> --dry-run`. Its first line has the account and region. Check with the
   user that they are the right ones.
3. Look for surprises in the plan: `delete`, an unexpected `create` (often a changed `id` or `app`), or tasks that are "no
   longer in the project".
4. After the user's go-ahead, run it without `--dry-run`.
5. Try one task: `npx portask trigger <task> '<json>' --stage <name> --wait`, if it is safe to run for real.

Active runs finish on the version they started with, so changing a task's steps is safe. Changing the **input** of a task that
others call isn't: keep accepting the old form until old runs have ended.

A failed deploy leaves finished parts in place. Fix the cause and run it again. To roll back, deploy the earlier commit.

## Settings

Defaults go in `portask.config.ts`, and a task overrides them in `platform: { aws: { … } }`:

```ts title="portask.config.ts"
import type {} from "@portask/aws" // types the "aws" settings
import { defineConfig } from "portask"

export default defineConfig({
  app: "shop", // part of every resource's name. Changing it deploys a second copy
  env: ["DATABASE_URL"], // copied from the shell or .env at deploy time
  platform: {
    aws: {
      memory: 512, // MB
      timeout: 300, // seconds for one stretch of work between waits, up to 900
      retentionDays: 14, // finished runs and idempotency keys, 1 to 90
      logRetentionDays: 30, // or false
    },
  },
})
```

Others: `architecture`, `environment`, `policies`, `role`, `vpc`, and `deadLetterArn`, an SQS queue for runs that failed or
never started.

- Lambda allows 4 KB of environment variables. For secrets, read AWS Secrets Manager inside the step that needs them.
- A task that uses other AWS services needs a managed policy in `policies`. All tasks of a stage share one role.
- Packages with native code (`.node` files) can't be bundled.

## Permissions of the app that triggers tasks

On `arn:aws:lambda:<region>:<account>:function:<app>_<stage>_*` and the same with `:*` at the end:
`lambda:InvokeFunction`, `lambda:ListDurableExecutionsByFunction`, `lambda:GetDurableExecution`,
`lambda:StopDurableExecution`, `lambda:SendDurableExecutionCallbackSuccess` and
`lambda:SendDurableExecutionCallbackFailure`.

Policies for deploying are in <https://examgoal.github.io/portask/operate/permissions/>.

## Find out why a run failed

1. `npx portask runs --stage <name> --task <task> --json` lists recent runs with their status.
2. `npx portask runs <run-id> --stage <name> --json` shows the error with its causes and stack. The stack has the original
   TypeScript lines.
3. `aws logs tail /aws/lambda/<app>_<stage>_<task> --since 1h` shows `ctx.log` lines and crashes.
4. For each operation's attempts, input and result, use the "Durable executions" tab of the function in the Lambda console.

| What you see                                                                | Likely cause                                                              |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| "still running when the time limit of its Lambda function was about to end" | One attempt takes longer than `timeout`. Raise it or split the step       |
| `AccessDenied` in a step                                                    | The task's role lacks a permission. Add a managed policy to `policies`    |
| `Runtime.OutOfMemory`, or a run that keeps restarting                       | Raise `memory`, or handle less data per step                              |
| "Task … is not deployed"                                                    | Wrong app, stage or region, or the task was never deployed                |
| `timed-out`                                                                 | The run took longer than `maxDuration`, waits included                    |
| "AWS is still deleting the Lambda function"                                 | A recent destroy hasn't finished. Wait a few minutes or use another stage |

Fix the code, add a test that shows the failure, and deploy. The failed run stays failed, so trigger a new one if its work
still has to be done, and check first which of its steps already took effect.

## Before production

Go through <https://examgoal.github.io/portask/operate/checklist/> with the user. The points most often missed: an alert when a
run fails (`onFailure`, or an EventBridge rule), idempotency keys on triggers, and deploys that run one at a time from CI.
