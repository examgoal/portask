---
title: Change a task safely
description: What happens to active runs when you deploy new code.
---

Runs can live for weeks, so there are usually some in progress when you deploy.

## On AWS, a run stays on its version

Every deploy publishes a new version of the function. A run that has started finishes on the version it started with, so
you can rename, reorder, add and remove steps freely. New runs use the new version.

What still can break an active run is anything **outside** the task's own code:

- **Calls between tasks.** `ctx.call` and `ctx.start` reach the version of the other task that is live at that moment. If
  you change that task's input, keep accepting the old form until the old runs have ended.
- **Events.** An active run checks the payload with the schema it was deployed with. Change event schemas by adding optional
  fields.
- **Databases and APIs.** Old code keeps running against your current database. Don't drop a column that a run from last week
  still writes to.

To see what is still active:

```sh
npx portask runs --stage prod
```

## Make a breaking change

Give the task a new ID and leave the old one in place:

1. Add `onboard-user-v2` and point your app at it.
2. Wait until the last run of `onboard-user` has ended.
3. Delete its code and deploy with `--prune`.

## In development

`portask dev` always uses your latest code. A waiting run whose recorded steps no longer match the code fails with a
`NonDeterminismError`. Start a new one.
