---
title: Limits and cost
description: How large, how long and how many, and what AWS charges for.
---

## Limits

| What                                        | Limit                                                   |
| ------------------------------------------- | ------------------------------------------------------- |
| Input, step result, event payload or output | 1 MB each, when encoded                                 |
| Operations in one run                       | 30,000. Steps, sleeps, calls, events and branches count |
| Data recorded in one run                    | 100 MB                                                  |
| Length of a run, waits included             | 366 days. Default: 30 days                              |
| Length of a step                            | The function's `timeout`: 5 minutes, up to 15           |
| How long finished runs can be looked up     | 1 to 90 days. Default: 14                               |
| Environment variables of a function         | 4 KB together                                           |
| Tasks                                       | No limit in portask. Each one is a Lambda function      |

An input that is checked against a schema, and an event payload, each take one extra operation.

Long error messages are shortened to 8,000 characters before they are recorded.

AWS also limits an account. In most regions, 5 million runs can be active at a time and 3,000 can start per second.
[AWS's quotas page](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html) has the current numbers.

## Concurrency

All Lambda functions in an account and region share one concurrency limit, often 1,000. A run only uses it while its code
runs, not while it waits.

- **In one run**, limit parallel work with [`concurrency`](/portask/write/parallel/) in `ctx.map`.
- **Across runs**, portask has no limit of its own yet. You can reserve concurrency for a function, which also caps it. Deploys
  leave this setting alone:

  ```sh
  aws lambda put-function-concurrency \
    --function-name shop_prod_sync-orders --reserved-concurrent-executions 5
  ```

  This caps how many runs compute at once, not how many are active. Lambda holds back new runs that are over the cap and
  tries them again for up to 6 hours.

## Cost

portask itself is free. AWS charges for:

- **compute**, while your code runs. Waiting is free, but each time a run resumes, its code runs again from the top.
- **durable operations**, **data written** and **data kept**. AWS's example prices are $8 per million operations, $0.25 per
  GB written and $0.15 per GB-month kept. Check the
  [pricing page](https://aws.amazon.com/lambda/pricing/) for your region.
- **logs** in CloudWatch, and **schedules** in EventBridge Scheduler.

As an example, a run with 10 operations that is started 100,000 times a month makes 1 million operations, so about $8, plus
compute.

To spend less:

- Put many small items in one step instead of one step per item.
- Return only what later steps need.
- Lower `retentionDays` if you don't look at old runs.
