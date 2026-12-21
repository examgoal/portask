---
title: Monitor and get alerts
description: Find out when a run fails, look at what it did, and watch the trend.
---

Nobody looks at a scheduled task until it has been broken for a month. Set up at least one alert before you rely on it.

## Hear about failures

Give the task an `onFailure`:

```ts title="src/tasks/report.ts"
import { task } from "portask"
import { alertTeam } from "../lib/alert"

export const report = task({
  id: "daily-report",
  schedule: { cron: "0 9 * * 1-5" },
  onFailure: alertTeam,
  run: async (_, ctx) => ctx.step("build", () => buildReport(new Date())),
})
```

```ts title="src/lib/alert.ts"
import type { TaskFailure } from "portask"

/** Use it as the `onFailure` of every task that matters. */
export async function alertTeam({ error, run }: TaskFailure) {
  await fetch(process.env.ALERT_WEBHOOK_URL!, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: `${run.taskId} failed: ${error.message}\nRun ${run.id}` }),
  })
}
```

It runs like a step, with the task's retry policy, and the run still counts as failed afterwards. It is **not** called when a
run is cancelled, reaches its `maxDuration`, or when Lambda kills the function, for example because it ran out of memory.

## Hear about everything else

AWS reports every change of a run's status to EventBridge, whatever the cause. This rule matches the runs of one stage that
failed or timed out. Send it to an SNS topic, a queue or a function:

```json
{
  "source": ["aws.lambda"],
  "detail-type": ["Durable Execution Status Change"],
  "detail": {
    "status": ["FAILED", "TIMED_OUT"],
    "functionArn": [{ "wildcard": "arn:aws:lambda:*:*:function:shop_prod_*" }]
  }
}
```

A run can also fail to start, for example when a schedule points to a function that is throttled for hours. Set
[`deadLetterArn`](/portask/reference/aws/) to the ARN of an SQS queue to keep the payload of runs that failed or never
started, and put an alarm on the queue's length.

## Hear about failed functions

Functions have no `onFailure`. These CloudWatch metrics make good alarms:

| Metric                                                           | Tells you                              |
| ---------------------------------------------------------------- | -------------------------------------- |
| `ApproximateNumberOfMessagesVisible` of a queue's `-dead` queue  | Messages that failed for good          |
| `ApproximateAgeOfOldestMessage` of a queue                       | It can't keep up                       |
| `5xx` of the API                                                 | Endpoints that fail                    |
| `Errors` of a Lambda function                                    | Subscribers, schedules and events that fail |

An endpoint that throws answers with a `500`, so it doesn't count under `Errors`. Neither does a message of a queue that will be
tried again.

## Look at a run

```sh
npx portask runs --stage prod                    # recent runs of every task
npx portask runs --stage prod --task onboard-user
npx portask runs <run-id> --stage prod           # its result or error
```

Add `--json` for scripts. For the steps of a run, open the function in the Lambda console and choose **Durable executions**.
It shows every operation with its attempts, input and result.

## Read the logs

`ctx.log` writes to CloudWatch Logs, to the group `/aws/lambda/<app>_<stage>_<id>`. A line of a task is written once, even when
it is replayed. Logs are kept for 30 days. Change that with
[`logRetentionDays`](/portask/reference/aws/).

```sh
aws logs tail /aws/lambda/shop_prod_onboard-user --follow
```

## Watch the trend

Lambda publishes metrics about durable executions to CloudWatch. These are good candidates for an alarm or a dashboard:

| Metric                                                              | Why                                                   |
| ------------------------------------------------------------------- | ----------------------------------------------------- |
| `DurableExecutionFailed`, `DurableExecutionTimedOut`                | Runs that went wrong                                  |
| `DurableExecutionDuration`                                          | A task that gets slower                               |
| `ApproximateRunningDurableExecutions`                               | Runs that pile up                                     |
| `DurableExecutionOperations`, `DurableExecutionStorageWrittenBytes` | What drives the [cost](/portask/operate/limits/#cost) |
