---
title: Permissions
description: What your code, your app and the person or pipeline that deploys may do on AWS.
---

Three parties need access. In the examples, replace `ACCOUNT`, `REGION`, `shop` and `prod` with yours.

## For your tasks and functions

A deploy creates one role per stage. It allows:

| Action                                                                 | On                                   |
| ---------------------------------------------------------------------- | ------------------------------------ |
| `lambda:CheckpointDurableExecution`, `lambda:GetDurableExecutionState` | functions of the same app and stage  |
| `lambda:InvokeFunction`                                                | functions of the same app and stage  |
| `logs:CreateLogGroup`, `logs:CreateLogStream`, `logs:PutLogEvents`     | log groups of the same app and stage |
| `sqs:SendMessage`, `sns:Publish`                                       | your `deadLetterArn`, if you set one |
| `sns:Publish`                                                          | topics of the same app and stage, if you have any |
| sending, receiving and deleting messages in SQS                        | queues of the same app and stage, if you have any |
| receiving and deleting messages in SQS                                 | queues that you name in an `sqs` trigger |

Code that uses other AWS services needs more. Add managed policies, either AWS's or your own:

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
Everything in a stage shares the role, so `policies` of one task or function apply to all of them.
:::

### Bring your own role

Set `role` to the ARN of a role that you manage. It needs what the table lists, and it has to trust
`lambda.amazonaws.com`. With a schedule, it has to trust `scheduler.amazonaws.com` too. When every task and function has
its own `role`, a deploy doesn't touch IAM except to pass those roles.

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

To [publish and send messages](/portask/start/trigger/#topics-queues-and-functions), add:

```json
{
  "Effect": "Allow",
  "Action": ["sns:Publish", "sqs:GetQueueUrl", "sqs:SendMessage"],
  "Resource": ["arn:aws:sns:REGION:ACCOUNT:shop_prod_*", "arn:aws:sqs:REGION:ACCOUNT:shop_prod_*"]
}
```

An app that only triggers tasks and calls functions needs just `lambda:InvokeFunction`, and `lambda:GetDurableExecution` if it uses idempotency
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

For [functions](/portask/functions/overview/) that something in AWS calls, add these statements. Leave out the services you don't
use:

```json
[
  {
    "Effect": "Allow",
    "Action": ["lambda:AddPermission", "lambda:GetPolicy", "lambda:RemovePermission"],
    "Resource": ["arn:aws:lambda:REGION:ACCOUNT:function:shop_*", "arn:aws:lambda:REGION:ACCOUNT:function:shop_*:*"]
  },
  {
    "Effect": "Allow",
    "Action": ["apigateway:GET", "apigateway:POST", "apigateway:PATCH", "apigateway:DELETE", "apigateway:TagResource"],
    "Resource": ["arn:aws:apigateway:REGION::/apis", "arn:aws:apigateway:REGION::/apis/*", "arn:aws:apigateway:REGION::/tags/*"]
  },
  {
    "Effect": "Allow",
    "Action": ["sns:ListTopics", "sns:ListSubscriptions", "sns:Unsubscribe"],
    "Resource": "*"
  },
  {
    "Effect": "Allow",
    "Action": ["sns:CreateTopic", "sns:DeleteTopic", "sns:ListTagsForResource", "sns:Subscribe", "sns:TagResource"],
    "Resource": "arn:aws:sns:REGION:ACCOUNT:shop_*"
  },
  {
    "Effect": "Allow",
    "Action": [
      "lambda:CreateEventSourceMapping",
      "lambda:DeleteEventSourceMapping",
      "lambda:ListEventSourceMappings",
      "lambda:ListTags",
      "lambda:TagResource",
      "lambda:UpdateEventSourceMapping",
      "sqs:ListQueues"
    ],
    "Resource": "*"
  },
  {
    "Effect": "Allow",
    "Action": [
      "sqs:CreateQueue",
      "sqs:DeleteQueue",
      "sqs:GetQueueAttributes",
      "sqs:GetQueueUrl",
      "sqs:ListQueueTags",
      "sqs:SetQueueAttributes",
      "sqs:TagQueue"
    ],
    "Resource": "arn:aws:sqs:REGION:ACCOUNT:shop_*"
  },
  {
    "Effect": "Allow",
    "Action": ["events:ListEventBuses", "events:ListRules"],
    "Resource": "*"
  },
  {
    "Effect": "Allow",
    "Action": [
      "events:DeleteRule",
      "events:ListTagsForResource",
      "events:ListTargetsByRule",
      "events:PutRule",
      "events:PutTargets",
      "events:RemoveTargets",
      "events:TagResource"
    ],
    "Resource": ["arn:aws:events:REGION:ACCOUNT:rule/shop_*", "arn:aws:events:REGION:ACCOUNT:rule/*/shop_*"]
  }
]
```

An `sns` trigger also needs `sns:Subscribe` on the topic it names.

:::note
These policies were put together from the calls that a deploy makes. They have not been tried on a real account with exactly
these permissions. If AWS denies something, the error names the missing action. Please
[tell us](https://github.com/examgoal/portask/issues).
:::

Someone who may create roles and attach policies can give themselves more access through them. Treat this policy like
administrator access to the parts it covers, and use a separate AWS account for production if you can.
