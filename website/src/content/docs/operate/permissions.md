---
title: Permissions
description: What your tasks, your app and the person or pipeline that deploys may do on AWS.
---

Three parties need access. In the examples, replace `ACCOUNT`, `REGION`, `shop` and `prod` with yours.

## For your tasks

A deploy creates one role per stage. It allows a task to:

| Action                                                                 | On                                   |
| ---------------------------------------------------------------------- | ------------------------------------ |
| `lambda:CheckpointDurableExecution`, `lambda:GetDurableExecutionState` | functions of the same app and stage  |
| `lambda:InvokeFunction`                                                | functions of the same app and stage  |
| `logs:CreateLogGroup`, `logs:CreateLogStream`, `logs:PutLogEvents`     | log groups of the same app and stage |
| `sqs:SendMessage`, `sns:Publish`                                       | your `deadLetterArn`, if you set one |

A task that uses other AWS services needs more. Add managed policies, either AWS's or your own:

```ts title="src/tasks/report.ts"
import type {} from "@portask/aws"
import { task } from "portask"

export const report = task({
  id: "report",
  platform: { aws: { policies: ["arn:aws:iam::123456789012:policy/reports-bucket"] } },
  run: async () => {},
})
```

:::caution
Tasks of a stage share the role, so `policies` of one task apply to all of them.
:::

### Bring your own role

Set `role` to the ARN of a role that you manage. It needs what the table lists, and it has to trust
`lambda.amazonaws.com`. If the task has a schedule, it has to trust `scheduler.amazonaws.com` too. When every task has its
own `role`, a deploy doesn't touch IAM except to pass those roles.

## For your app

This lets the [client](/portask/start/trigger/) start, find and cancel runs, and complete events:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "lambda:InvokeFunction",
        "lambda:ListDurableExecutionsByFunction",
        "lambda:GetDurableExecution",
        "lambda:StopDurableExecution",
        "lambda:SendDurableExecutionCallbackSuccess",
        "lambda:SendDurableExecutionCallbackFailure"
      ],
      "Resource": [
        "arn:aws:lambda:REGION:ACCOUNT:function:shop_prod_*",
        "arn:aws:lambda:REGION:ACCOUNT:function:shop_prod_*:*"
      ]
    }
  ]
}
```

An app that only triggers tasks needs just `lambda:InvokeFunction`, and `lambda:GetDurableExecution` if it uses idempotency
keys.

Anyone with `lambda:GetDurableExecution` can read a run's input and output.

## To deploy

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "sts:GetCallerIdentity",
        "lambda:ListFunctions",
        "scheduler:ListSchedules",
        "scheduler:GetSchedule",
        "scheduler:CreateSchedule",
        "scheduler:UpdateSchedule",
        "scheduler:DeleteSchedule",
        "scheduler:CreateScheduleGroup",
        "scheduler:DeleteScheduleGroup"
      ],
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": [
        "lambda:CreateFunction",
        "lambda:CreateAlias",
        "lambda:DeleteFunction",
        "lambda:GetFunctionConfiguration",
        "lambda:ListDurableExecutionsByFunction",
        "lambda:ListTags",
        "lambda:ListVersionsByFunction",
        "lambda:PublishVersion",
        "lambda:StopDurableExecution",
        "lambda:TagResource",
        "lambda:UpdateAlias",
        "lambda:UpdateFunctionCode",
        "lambda:UpdateFunctionConfiguration"
      ],
      "Resource": ["arn:aws:lambda:REGION:ACCOUNT:function:shop_*", "arn:aws:lambda:REGION:ACCOUNT:function:shop_*:*"]
    },
    {
      "Effect": "Allow",
      "Action": ["logs:CreateLogGroup", "logs:PutRetentionPolicy"],
      "Resource": "arn:aws:logs:REGION:ACCOUNT:log-group:/aws/lambda/shop_*"
    },
    {
      "Effect": "Allow",
      "Action": [
        "iam:AttachRolePolicy",
        "iam:CreateRole",
        "iam:DeleteRole",
        "iam:DeleteRolePolicy",
        "iam:DetachRolePolicy",
        "iam:GetRole",
        "iam:GetRolePolicy",
        "iam:ListAttachedRolePolicies",
        "iam:PassRole",
        "iam:PutRolePolicy",
        "iam:TagRole",
        "iam:UpdateAssumeRolePolicy"
      ],
      "Resource": "arn:aws:iam::ACCOUNT:role/shop_*"
    }
  ]
}
```

:::note
This policy was put together from the calls that a deploy makes. It has not been tried on a real account with exactly these
permissions. If AWS denies something, the error names the missing action. Please
[tell us](https://github.com/examgoal/portask/issues).
:::

Someone who may create roles and attach policies can give themselves more access through them. Treat this policy like
administrator access to the parts it covers, and use a separate AWS account for production if you can.
