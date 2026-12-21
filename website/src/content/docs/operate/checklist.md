---
title: Production checklist
description: What to go through before you rely on your tasks and functions.
---

## The code

- [ ] Every side effect is in a [step](/portask/start/how-it-works/#the-rule), and every step is safe to run twice. Payments
      and emails use the step's [`idempotencyKey`](/portask/write/steps/#idempotency).
- [ ] Callers that may retry pass an [`idempotencyKey`](/portask/start/trigger/#start-it-only-once) when they trigger a task.
- [ ] Steps that call other services have a [`timeout`](/portask/write/steps/#timeouts), and give up at once on errors that
      won't go away.
- [ ] Each `ctx.waitForEvent` has a timeout you chose on purpose, and the task handles the case that nobody answers.
- [ ] A [test](/portask/write/testing/) covers the normal path, a failing step and an event that times out.
- [ ] No step returns a [secret](/portask/operate/secrets/#secrets), or more personal data than needed.

### If you have functions

- [ ] Each [endpoint](/portask/functions/http/) that isn't meant for everyone [checks who is
      calling](/portask/recipes/protect-endpoint/), and whether they may see what they ask for.
- [ ] Every function that handles messages or events is safe to run twice.
- [ ] CORS lists your own origins, not `"*"`.

## The deployment

- [ ] Production has its own stage, ideally in its own AWS account.
- [ ] Deploys come [from CI](/portask/operate/ci/), one at a time, with short-lived credentials.
- [ ] The app's role has [only the permissions it needs](/portask/operate/permissions/#for-your-app).
- [ ] `timeout` covers the slowest step, and `memory` is enough for the largest input.
- [ ] `retentionDays` is long enough to look into a problem that you notice late.

## The day after

- [ ] Someone [hears about failures](/portask/operate/monitoring/). You have seen the alert arrive once.
- [ ] `deadLetterArn` points to a queue for tasks whose runs must not get lost.
- [ ] Someone hears about messages in a [dead letter queue](/portask/functions/queues/#when-a-message-fails).
- [ ] A slow database or API can't be [overwhelmed](/portask/operate/limits/#concurrency) by a burst of runs.
- [ ] You have tried a [rollback](/portask/operate/deploy/#roll-back) on a test stage.
- [ ] You have read [what has been tested on AWS](/portask/project/status/) and tried what matters to you yourself.
