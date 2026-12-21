---
title: Troubleshooting
description: Common errors, what causes them and what to do.
---

## In a run

### `NonDeterminismError`: The task took a different path when it was replayed

The run asked for another operation than the one it recorded. Either the task's code changed while the run was waiting,
which only happens in `portask dev`, or the task decides something outside a step. Look for `Date.now()`, `Math.random()`,
`process.env` and reads from a database between `ctx` calls, and move them [into a step](/portask/start/how-it-works/#the-rule).

### `TaskUsageError`: … was called while … was still running

There are two operations at the same time. Add the missing `await`, or use [`ctx.all`](/portask/write/parallel/). In a
branch, use the `ctx` that the branch is given.

### `SerializationError`: The result of step … has a … instance

A step returned a class instance, a function or something else that can't be stored. Return
[plain data](/portask/write/steps/#what-a-step-can-return).

### A variable is `undefined` after a sleep

It was assigned inside a step. On replay the step's function doesn't run. [Return the
value](/portask/start/how-it-works/#return-data-from-a-step) instead.

### A step "was still running when the time limit of its Lambda function was about to end"

One attempt took longer than the function may run. Raise
[`platform.aws.timeout`](/portask/reference/aws/), which can be up to 900 seconds, or split the step.

### The run took longer than its `maxDuration`

Sleeps and event timeouts count too. The default is 30 days. Set [`maxDuration`](/portask/write/tasks/) on the task, up to
`"366d"`.

### `NotFoundError` when an event is completed

The token was used before, the wait timed out, or the run has ended. [Handle it](/portask/write/waiting/#handle-a-late-or-repeated-answer)
where you complete events.

## In your editor

### Argument of type 'string' is not assignable to parameter of type 'AnyTask'

The client doesn't know a task with that ID. Check the spelling, and that the module you pass to `createClient<typeof …>`
exports the task. If every ID is refused, that module has an error of its own, such as an import without its file extension
under `module: nodenext`.

## When deploying

### Could not load credentials, or the token has expired

Sign in again, for example with `aws sso login`, and check `AWS_PROFILE`. `aws sts get-caller-identity` shows who you are.

### No AWS region is set

Pass `--region`, or set `AWS_REGION`.

### Someone else's function

"… was not made by portask" means that a function or role with that name exists and doesn't carry portask's tags. Rename
your app or choose another stage.

### AWS is still deleting the Lambda function

Lambda deletes durable functions in the background, which can take a few minutes. Try again later, or use another stage. If
it takes longer, run `portask destroy` for the stage again: a run that started at the last moment may be holding it up.

### Another deploy changed it at the same time

Two deploys of the same stage overlapped. The live version is untouched. Deploy again, and let your pipeline run
[one deploy at a time](/portask/operate/ci/).

### Could not resolve, or no loader for `.node` files

The bundle can't include a package. See [what gets bundled](/portask/operate/deploy/#what-gets-bundled).

## In development

### Another `portask dev` is already running in this project

Only one can use the project's data at a time. Stop the other one.

### The dev server of another app is listening

The command found a dev server that belongs to another project. Start `portask dev` in this one.

### Start over

Stop `portask dev` and delete the `.portask` folder. It only holds local runs. Do this too if a step ends the whole process
each time `portask dev` resumes it.

## Still stuck?

[Open an issue](https://github.com/examgoal/portask/issues/new/choose) with the smallest task that shows the problem.
