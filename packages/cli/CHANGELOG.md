# @portask/cli

## 0.2.0

### Minor Changes

- b303767: Made ready for production use, with [documentation](https://examgoal.github.io/portask/) and
  [skills for AI agents](https://examgoal.github.io/portask/project/ai-agents/).

  **Functions**

  portask is no longer only for durable tasks. It also defines, runs locally, tests and deploys ordinary functions:
  - `http` for endpoints behind API Gateway, with typed path parameters and validated queries and bodies
  - `topic` and `subscribe` for SNS, and `queue` for SQS with retries per message and a dead letter queue
  - `fn` for functions that your app calls, that run on a schedule, or that AWS events start: `s3`, `eventBridge`, `sns` and `sqs`
    from `@portask/aws/events`
  - `client.publish`, `client.send` and `client.call`, and `ctx.publish` and `ctx.send` in tasks
  - `t.request`, `t.deliver`, `t.call` and `t.outbox` in `portask/testing`
  - `portask dev` serves endpoints on a second port and shows every call in the dashboard. `portask trigger` also sends messages
    and calls functions

  See [Functions or tasks?](https://examgoal.github.io/portask/functions/overview/)

  **New**
  - `onFailure` on a task is called when a run has failed, for example to alert someone.
  - `logRetentionDays` and `deadLetterArn` in the AWS settings. Logs are now kept for 30 days instead of forever. Set
    `logRetentionDays: false` to leave your log groups alone.
  - Deploys delete versions of a task that were replaced more than a day ago and have no runs left.
  - `--json` for `portask trigger` and `portask runs`.
  - Steps can return a `Buffer` and types that refer to themselves.
  - Errors keep their `code` and `status` when they are recorded.

  **Fixed in tasks**
  - Inputs and event payloads are validated once, not again on every replay. A schema that requires a date in the future no
    longer fails a run after a sleep.
  - A run no longer hangs `portask dev` and the test runner after a failed `ctx.all` or `ctx.map` whose other branches were
    waiting.
  - An error with a very long message no longer fails the whole run on AWS.
  - An event that was completed is no longer lost when `notify` fails afterwards.
  - `RetryAfterError` with an invalid duration uses the usual delay instead of hiding the error.
  - `portask dev` and the test runner notice a replay that leaves out recorded steps.
  - On AWS, a step that can't finish within the function's `timeout` fails with a `StepTimeoutError` instead of starting over
    without end.
  - Completing an event twice on AWS throws a `NotFoundError`, as it does locally.

  **Fixed in deploys**
  - Two deploys at the same time can no longer put the wrong code live.
  - A failed Lambda update no longer blocks later deploys of that task.
  - `destroy` and `--prune` stop runs that start while a task is being deleted.
  - CommonJS packages that use `__dirname` or `__filename` work.
  - The first error in a new Lambda container no longer costs most of a second, and uploads are smaller. Source maps now cover
    your own code and leave out the libraries in the bundle.
  - Invalid environment variables are reported before anything changes, and an error names every task that failed.
  - With your own `role` for every task, a deploy needs no access to IAM.

  **Fixed in the CLI**
  - `portask dev` runs TypeScript packages of your workspace and modules that a step imports later.
  - Commands end when a task file leaves a timer or connection open.
  - `portask trigger` and `portask runs` no longer talk to another project's dev server.

  Local runs from earlier versions are removed the first time you start `portask dev`.

### Patch Changes

- Updated dependencies [b303767]
  - portask@0.2.0
  - @portask/aws@0.2.0

## 0.1.1

### Patch Changes

- Published from GitHub Actions as a trusted publisher, so npm shows which commit and workflow built each package. The code is the same as in 0.1.0.
- Updated dependencies
  - portask@0.1.1
  - @portask/aws@0.1.1
