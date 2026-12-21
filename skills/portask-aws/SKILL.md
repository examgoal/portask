---
name: portask-aws
description: Deploy, configure, watch and debug portask tasks and functions on AWS (Lambda, API Gateway, SNS, SQS, EventBridge). Use when the user wants to deploy or destroy a portask stage, set up CI deploys, IAM permissions, environment variables, alerts or limits for portask code, or find out why a deployed run, endpoint or message failed. Says which commands change the user's AWS account and need their consent.
license: MIT
---

# portask on AWS

`portask deploy` turns each task into a Lambda durable function in the user's own account, and each function into an ordinary one
with the API Gateway route, SNS topic, SQS queue, EventBridge rule or schedule that calls it. There is no portask server and no
state file.

## What needs consent

These change the user's AWS account. Run them only when the user asked for exactly that, with the stage they named:

- `npx portask deploy` creates and updates Lambda functions, a role, schedules, topics, queues, rules and an API. **Endpoints
  are public** as soon as they are deployed
- `npx portask deploy --prune` also deletes what left the project: it stops runs, and deletes queues with their
  messages
- `npx portask destroy --stage <name>` stops all runs of a stage and deletes it, with its run history, its queues
  and the address of its endpoints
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
5. If there are `http` functions, the deploy prints their address. Say which of them don't check who is calling.
6. Try one task: `npx portask trigger <task> '<json>' --stage <name> --wait`, if it is safe to run for real.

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

- `timeout` is 60 by default for functions, and 30 at most for `http`.
- Lambda allows 4 KB of environment variables. For secrets, read AWS Secrets Manager inside the step that needs them.
- Code that uses other AWS services needs a managed policy in `policies`. Everything in a stage shares one role.
- Packages with native code (`.node` files) can't be bundled.

## Permissions of the app that uses the client

On `arn:aws:lambda:<region>:<account>:function:<app>_<stage>_*` and the same with `:*` at the end:
`lambda:InvokeFunction`, `lambda:ListDurableExecutionsByFunction`, `lambda:GetDurableExecution`,
`lambda:StopDurableExecution`, `lambda:SendDurableExecutionCallbackSuccess` and
`lambda:SendDurableExecutionCallbackFailure`.

To publish and send messages: `sns:Publish` on `arn:aws:sns:<region>:<account>:<app>_<stage>_*`, and `sqs:GetQueueUrl` and
`sqs:SendMessage` on `arn:aws:sqs:<region>:<account>:<app>_<stage>_*`.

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

## Find out why a function failed

1. `aws logs tail /aws/lambda/<app>_<stage>_<id> --since 1h`. Each line is a JSON object with the `functionId` and `requestId`.
2. Messages that a queue gave up on are in the SQS queue `<app>_<stage>_<id>-dead`, with an `error` attribute.

| What you see                                | Likely cause                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `500` with "Internal server error"          | The function threw. The log has the error. No line: it ran out of time or memory            |
| `{"message":"Not Found"}`                   | No route matches. Check the method, and for a slash at the end                              |
| The browser reports CORS                    | The page's origin is missing in `http.cors` of the config                                   |
| S3 uploads don't start the function         | The bucket doesn't send its events to EventBridge, or the key doesn't match                 |
| A message is handled again and again        | The function takes longer than its `timeout`, or throws                                     |

## Before production

Go through <https://examgoal.github.io/portask/operate/checklist/> with the user. The points most often missed: endpoints that don't check
who is calling, an alarm on dead letter queues, an alert when a run fails (`onFailure`, or an EventBridge rule), idempotency keys on triggers, and deploys that run one at a time from CI.
