---
title: Write an adapter
description: Bring portask to another platform.
---

An adapter brings portask to another platform. It has up to four parts, and the first is the important one:

1. an **engine**, which makes operations durable
2. a **client transport**, which starts runs and looks them up
3. a **deployer**, if the platform needs one
4. an entry point for plain [functions](/portask/functions/overview/), if you want to support them

[`packages/aws`](https://github.com/examgoal/portask/tree/main/packages/aws) is a complete example.

## The engine

An engine implements five operations and may add a `finish` check. Core handles types, validation, encoding, naming, errors and `ctx` itself.

```ts
import type { DurableEngine } from "portask/adapter"
```

| Operation | What it has to do                                                                                      |
| --------- | ------------------------------------------------------------------------------------------------------ |
| `step`    | Run `execute` until it succeeds, waiting `nextRetryDelay(...)` between attempts, and record the result |
| `sleep`   | Suspend for a time, or until a date                                                                    |
| `call`    | Start another task, suspend, and return its output                                                     |
| `event`   | Make a token, give it to `notify`, and suspend until the event is completed, failed or timed out       |
| `fanOut`  | Run branches concurrently, each with its own engine                                                    |

Two optional extras: `finish()` lets an engine that can tell report operations that a replay left out, and a step attempt's
`timeLimit` makes core stop a step that the platform is about to cut off.

The contract is documented on [`DurableEngine`](https://github.com/examgoal/portask/blob/main/packages/portask/src/adapter/engine.ts). In short:

- An operation that has finished returns its recorded result, or throws its recorded failure, without running again.
- `op.id` is unique in a run and stable across replays. Use it as the storage key. `op.name` is for display.
- An operation that fails for good throws an `OperationError`.
- To suspend, leave the operation's promise pending and end the invocation. Don't throw, because a task could catch it.

The platform's entry point reads the payload, builds an engine and hands both to `runTask`:

```ts
import { readEnvelope, runTask } from "portask/adapter"
```

## Plain functions

Functions need no engine. `portask/adapter` has one helper per kind, which checks the input, calls the function and turns errors into
what the platform should do next:

| Helper                                     | Gives back                                             |
| ------------------------------------------ | ------------------------------------------------------ |
| `runHttp(fn, request, params, host)`       | a `Response`, for errors too                           |
| `runQueue(fn, message, attempt, host)`     | completed, try again after a delay, or give up         |
| `runSubscriber(fn, message, host)`         | nothing. It throws if the function failed              |
| `runFn(fn, envelope, host)`, `runEvent(…)` | the encoded result, or nothing                         |

`host` says how to log, start tasks, publish and send. Triggers for `on` are objects with a `read` method that turns what the platform
sends into events.

## The conformance suite

`portask/conformance` has the scenarios that every engine must pass. Give it a function that runs a task to its end on
your platform or its simulator:

```ts title="test/conformance.test.ts"
import { type ConformanceOutcome, type ConformanceRequest, conformanceCases } from "portask/conformance"
import { it } from "vitest"

/** Runs `task` to its end, answers the waits for `events`, and returns the outcome. */
declare function execute(request: ConformanceRequest): Promise<ConformanceOutcome>

for (const testCase of conformanceCases) it(testCase.name, () => testCase.run(execute))
```

See how [AWS](https://github.com/examgoal/portask/blob/main/packages/aws/test/lambda.conformance.test.ts) and the
[local engine](https://github.com/examgoal/portask/blob/main/packages/portask/test/local.conformance.test.ts) do it.

## Platform settings

Declare your settings on `PlatformOptions`. They are typed as soon as your package is imported somewhere in a project.

```ts
declare module "portask" {
  interface PlatformOptions {
    myPlatform?: { region?: string }
  }
}
```

## Cloudflare Workflows

This adapter doesn't exist yet. The engine contract was designed with it in mind:

| Operation | AWS Lambda       | Cloudflare Workflows                                                          |
| --------- | ---------------- | ----------------------------------------------------------------------------- |
| `step`    | `context.step`   | `step.do`                                                                     |
| `sleep`   | `context.wait`   | `step.sleep`, `step.sleepUntil`                                               |
| `call`    | `context.invoke` | create the child in a step, then wait for an event that it sends when it ends |
| `event`   | `createCallback` | `step.do` for `notify`, then `step.waitForEvent`                              |
| `fanOut`  | `parallel`       | `Promise.all`, with `op.id` in the step names                                 |

Points to settle: step names are the storage key there, so use `op.id`. Retry delays are set up front, so
`RetryAfterError` needs a loop of single attempts. Tokens need the instance ID in them, because events are sent to an
instance. The client needs either a Worker binding or Cloudflare's API.
