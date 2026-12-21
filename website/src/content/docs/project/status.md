---
title: Status and versions
description: What has been tested, what has not, and what the version numbers promise.
---

portask is new. It is below 1.0, and we don't know of anyone who runs it in production yet. This page says what you can and
can't rely on.

## What has been tested

**On a real AWS account**, in December 2026 and in `ap-south-1`, with the code of version 0.2:

- endpoints: path parameters, repeated query parameters, cookies, and the answers to an invalid body and an unknown path
- calling a function from an app
- a message that goes through a topic and a queue, fails once, is tried again and starts a task
- steps, retries, events, `ctx.map`, schedules, cancelling, idempotency keys and `onFailure`
- a step that runs out of time
- a deploy without changes, a deploy with a new environment variable, and `destroy`

**With version 0.1**, on the same account:

- steps, retries, sleeps, events, `ctx.call`, `ctx.start`, `ctx.map`, and a task that calls itself
- schedules
- typed errors, cancelling, `maxDuration` and idempotency keys
- a redeploy during a sleep: the run finished on the version it started with
- repeated deploys without changes, `--prune`, and `destroy` with a run in progress

**In automated tests**, on every change:

- one suite of behaviours runs on both the local engine and AWS's own simulator of Lambda durable functions
- functions run on the local engine and in the Lambda handler, with events in the form that AWS documents
- the deployer runs against a fake AWS, including deploys that fail halfway or overlap
- a deployed bundle runs in plain Node.js
- the code samples in these docs are type-checked

**Not tried on a real account:**

- [AWS events](/portask/functions/events/), and `fn` on a schedule
- FIFO queues, and messages that end up in a dead letter queue
- `deadLetterArn`, `logRetentionDays` and the deletion of old versions
- `vpc`, `role`, `policies` and `x86_64`
- the China and GovCloud partitions
- runs that last for days, and heavy load

If you try one of these, please [say how it went](https://github.com/examgoal/portask/issues). `pnpm test:aws` in the
[repository](https://github.com/examgoal/portask) runs a set of functions and tasks on your own account and cleans up after itself.

## What versions promise

- **Below 1.0**, a minor version such as 0.2 can change the API. The
  [changelog](https://github.com/examgoal/portask/blob/main/packages/portask/CHANGELOG.md) says what to do. Patch versions
  don't break anything.
- **Active runs survive an upgrade.** On AWS they finish on the version of portask that they were deployed with. A newer
  client can read what older tasks recorded.
- **Deploy first, then update your app.** An older task refuses input from a client whose format it doesn't know, instead of
  misreading it.
- **All packages share one version.** Update `portask`, `@portask/aws` and `@portask/cli` together.

You need Node.js 22.13 or newer. Types work with TypeScript 5.9 and 7.

## Not there yet

- Cloudflare Workers
- a dashboard for deployed tasks. The Lambda console shows their steps
- your own domain for endpoints, streamed responses and WebSockets
- limits on how many runs of a task are active at once. [Limits](/portask/operate/limits/#concurrency) has a way to cap
  how many compute at once
- running a failed run again from the step that failed
- packages with native code

## Security

Report a vulnerability [privately on GitHub](https://github.com/examgoal/portask/security/advisories/new). Packages are
published from GitHub Actions with provenance. Check it with:

```sh
npm audit signatures
```
