---
title: Plain functions and AWS events
description: Call a function from your app, run it on a schedule, or let S3, EventBridge, SNS and SQS start it.
---

## Call it from your app

`fn` takes an input and gives back a result:

```ts title="src/functions/convert.ts"
import { fn } from "portask"
import { z } from "zod"

export const convert = fn({
  id: "convert",
  input: z.object({ html: z.string() }),
  platform: { aws: { memory: 2048 } },
  run: async ({ html }) => ({ text: html.replace(/<[^>]+>/g, "") }),
})
```

```ts
const { text } = await client.call("convert", { html: "<b>Hi</b>" }) // typed, like everything else
```

`call` waits for the result and throws the function's error if it fails. It doesn't try again. The input and the result can
have 1 MB each, and hold what a [task's](/portask/write/steps/#what-a-step-can-return) can.

This suits work that needs more memory than your app has, or its own permissions. A function isn't reachable from the
internet: callers need AWS credentials that [allow it](/portask/operate/permissions/#for-your-app).

## Run it on a schedule

```ts
import { fn } from "portask"

export const cleanUp = fn({
  id: "clean-up",
  schedule: { cron: "0 3 * * *", timezone: "Europe/Berlin" },
  run: async (_, ctx) => ctx.log.info("Cleaning up", { due: ctx.scheduledAt }),
})
```

`schedule` takes the same options as [that of a task](/portask/write/schedules/). If the function throws, AWS tries it again
twice.

## React to AWS events

`@portask/aws/events` has triggers for `on`. The event that `run` gets is typed.

:::note
These functions only work on AWS, unlike everything else you write with portask. To try one in `portask dev`, call it from the
dashboard or with `portask trigger` and pass the event as input.
:::

### Files in S3

```ts title="src/functions/uploads.ts"
import { s3 } from "@portask/aws/events"
import { fn } from "portask"

export const onUpload = fn({
  id: "on-upload",
  on: s3({ bucket: "shop-photos", prefix: "uploads/", suffix: ".jpg" }),
  run: async ({ bucket, key, size }, ctx) => ctx.log.info("New photo", { bucket, key, size }),
})
```

`when: "deleted"` reacts to deleted objects instead. Overwriting an object counts as creating it.

The bucket has to send its events to EventBridge. Turn that on once, in the bucket's **Properties** under **Event
notifications**, and give AWS about five minutes. portask doesn't change your buckets.

:::caution
A function that writes to the same bucket can start itself, again and again. Write to another bucket, or to a prefix that the
trigger doesn't match.
:::

### Anything on EventBridge

```ts
import { eventBridge } from "@portask/aws/events"
import { fn } from "portask"

export const onStop = fn({
  id: "on-stop",
  on: eventBridge<{ "instance-id": string; state: string }>({
    pattern: {
      source: ["aws.ec2"],
      "detail-type": ["EC2 Instance State-change Notification"],
      detail: { state: ["stopped"] },
    },
  }),
  run: async ({ detail }, ctx) => ctx.log.warn("An instance stopped", { id: detail["instance-id"] }),
})
```

`pattern` is an [EventBridge event pattern](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-event-patterns.html).
`bus` names another event bus than the default one. The type of `detail` is what you say it is. It isn't checked.

### An SNS topic of your own

```ts
import { sns } from "@portask/aws/events"
import { fn } from "portask"

export const onAlarm = fn({
  id: "on-alarm",
  on: sns({ topicArn: "arn:aws:sns:eu-west-1:123456789012:alarms" }),
  run: async ({ subject, message }) => slack.post("#alerts", subject ?? message),
})
```

Use this for topics that exist already. For new ones, [`topic` and `subscribe`](/portask/functions/topics/) are easier, and
typed. The topic has to be in the region you deploy to.

### An SQS queue of your own

```ts
import { sqs } from "@portask/aws/events"
import { fn } from "portask"

export const onLegacyJob = fn({
  id: "on-legacy-job",
  on: sqs({ queueArn: "arn:aws:sqs:eu-west-1:123456789012:legacy-jobs" }),
  platform: { aws: { timeout: 30 } },
  run: async ({ body, attempt }, ctx) => ctx.log.info("Job", { body, attempt }),
})
```

`body` is text. If `run` throws, the message comes back, as the queue's own settings say, so give the queue a dead letter queue.
Messages are handled one after the other. In a FIFO queue, those after a failed one wait for it.

The queue's **visibility timeout** must not be shorter than the function's `timeout`, or the deploy refuses. SQS has 30 seconds by
default, and functions 60. AWS recommends six times the function's `timeout`. For new queues, use
[`queue`](/portask/functions/queues/).

### Something else

Anything that can invoke a Lambda function can start an `fn` without `on`. Point it at the `live` alias of
`<app>_<stage>_<id>`. The event it sends is checked against `input`. A deploy leaves subscriptions and triggers alone that you
made yourself.

## When an event fails

For S3, EventBridge and SNS, AWS tries again twice, after about one and then two more minutes. Then the event is dropped,
unless you set a [`deadLetterArn`](/portask/reference/aws/). A `NonRetryableError` isn't tried again. Events can arrive twice and
in any order.
