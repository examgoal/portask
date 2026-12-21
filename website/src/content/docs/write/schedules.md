---
title: Schedules
description: Run a task on a cron schedule, with a time zone.
---

```ts title="src/tasks/report.ts"
import { task } from "portask"

export const report = task({
  id: "daily-report",
  schedule: { cron: "0 9 * * 1-5", timezone: "Europe/Berlin" },
  run: async (_, ctx) => {
    const day = ctx.run.scheduledAt ?? (await ctx.now())
    return ctx.step("build", () => buildReport(day))
  },
})
```

Cron has five fields: minute, hour, day of month, month and day of week. They take numbers, names such as `MON`, lists,
ranges and steps. The time zone defaults to UTC and follows daylight saving time.

`ctx.run.scheduledAt` is the time the schedule was due. It is only set on scheduled runs, so a run that you start by hand
needs a fallback.

## With input

A task that takes input also needs `schedule.input`: a value, or a function that gets `{ scheduledAt }`.

```ts
import { task } from "portask"
import { z } from "zod"

export const digest = task({
  id: "digest",
  input: z.object({ since: z.date() }),
  schedule: {
    cron: "0 * * * *",
    input: ({ scheduledAt }) => ({ since: new Date(scheduledAt.getTime() - 3_600_000) }),
  },
  run: async ({ since }, ctx) => ctx.step("send", () => sendDigest(since)),
})
```

## On AWS

A plain [function](/portask/functions/events/#run-it-on-a-schedule) can have a schedule too.

A deploy creates an [EventBridge Scheduler](https://docs.aws.amazon.com/scheduler/latest/UserGuide/what-is-scheduler.html)
schedule for each of them, and removes it when it is gone from your code.

- A schedule fires **at least once**. If a second run would do harm, check in a step whether the work for `scheduledAt` is
  done already.
- A run doesn't wait for the previous one. If a run can take longer than the interval, expect them to overlap.
- AWS can't restrict the day of the month and the day of the week in one schedule. A deploy tells you if a task tries.

To pause a schedule, remove `schedule` from the task and deploy.
