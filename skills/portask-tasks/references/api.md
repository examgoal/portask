# portask API

## Contents

- [task](#task)
- [ctx](#ctx)
- [Client](#client)
- [Errors](#errors)
- [Test runner](#test-runner)
- [Commands](#commands)

Durations are strings: `"500ms"`, `"30s"`, `"5m"`, `"2h"`, `"3d"`, `"1w"`.

## task

```ts
import { task, unchecked } from "portask"

export const greet = task({
  id: "greet", // a letter, then letters, digits, "-" and "_", at most 64
  input: unchecked<{ name: string }>(), // or any Standard Schema: Zod, Valibot, ArkType. Leave out for no input
  retry: { maxAttempts: 3, initialDelay: "1s", maxDelay: "5m", backoff: 2, jitter: true }, // or false
  maxDuration: "30d", // the default. Sleeps and event timeouts count. At most "366d"
  onFailure: ({ error, input, run, log }) => log.error(`${run.id} failed`, { error: error.message, input }),
  platform: { aws: { memory: 512, timeout: 300 } }, // needs `import type {} from "@portask/aws"` somewhere
  run: async ({ name }, ctx) => ctx.step("greet", () => `Hello, ${name}!`),
})
```

A schedule goes in `schedule: { cron, timezone?, input? }`. Cron has five fields, and the time zone defaults to UTC. A task
with input needs `schedule.input`: a value, or a function that gets `{ scheduledAt }`. The run sees the due time as
`ctx.run.scheduledAt`, which is `undefined` when someone starts the task by hand.

`onFailure` is retried like a step. It isn't called for runs that are cancelled or reach `maxDuration`. Its `input` is
`undefined` if the input itself was invalid.

## ctx

- `ctx.step(name, fn)` or `ctx.step(name, { retry?, timeout? }, fn)`. `fn` gets
  `{ attempt, signal, idempotencyKey, log }`. Pass `signal` to `fetch` when you set a `timeout`.
- `ctx.sleep(name, duration)` and `ctx.sleepUntil(name, date)`
- `ctx.waitForEvent(name, event, { timeout, notify? })`. `notify(token)` runs like a step. The payload is validated.
- `ctx.call(task, input)` waits for the output. `ctx.start(task, input)` returns `{ id, taskId }` at once.
- `ctx.all(name, branches, { concurrency? })` and `ctx.map(name, items, fn, { concurrency? })`. If a branch fails, the others
  stop and its error is thrown. Catch inside the branch to let the others finish.
- `ctx.publish(topic, message)` and `ctx.send(queue, message, { delay? })`. Retried like a step, so don't put them in one.
- `ctx.now()`, `ctx.uuid()`, `ctx.log`, `ctx.run`

Names must not start with `$` and can repeat, for example in a loop.

## Client

```ts
const run = await client.trigger("onboard-user", { userId: "u1" }, { idempotencyKey: "u1" })
const now = await client.runs.get(run) // or an ID that you stored
const done = await client.runs.wait(run, { timeout: "2m", interval: "1s" })
if (done.status === "completed") console.log(done.output)
else console.error(done.status, done.error.message)

await client.runs.cancel(run) // tasks that it called keep running
await client.events.complete("approval", token, { ok: true })
await client.events.fail(token, "The manager left")
```

`status` is `"running"`, `"completed"`, `"failed"`, `"cancelled"` or `"timed-out"`. Pass the task or event itself instead of
its ID to validate before sending.

`createClient` takes `aws({ app, stage, region? })` from `@portask/aws`, or `devServer({ url? })` from `portask`.

## Errors

All are exported from `portask`, and `instanceof` works on recorded errors too.

| Error                      | When                                                             |
| -------------------------- | ---------------------------------------------------------------- |
| `StepFailedError`          | A step used up its attempts. `.step`, `.cause`                   |
| `StepTimeoutError`         | An attempt took too long. Usually the `cause` of the one above   |
| `TaskCallError`            | `ctx.call` failed. `.taskId`, `.cause`                           |
| `EventTimeoutError`        | Nobody completed the event in time                               |
| `EventFailedError`         | The event was failed. `.cause`                                   |
| `ValidationError`          | Bad input or payload. `.issues`                                  |
| `SerializationError`       | A value can't be stored, or is over 1 MB                         |
| `NonRetryableError`        | Throw it in a step to give up at once                            |
| `RetryAfterError`          | Throw it in a step to choose the next delay                      |
| `NotFoundError`            | From the client: no such task or run, or the event isn't waiting |
| `IdempotencyConflictError` | From the client: the key was used with a different input         |

A recorded `cause` keeps `name`, `message`, `code` and `status`. Compare `error.cause.name` for your own error classes,
because their `instanceof` is lost.

## Test runner

```ts
import { createTestRunner } from "portask/testing"
import { sendEmail } from "../src/tasks"

const t = createTestRunner({ now: new Date("2027-01-01T00:00:00Z") })
t.mockStep("charge", () => ({ id: "ch_1" })) // throw in it to fail the attempt
t.mockTask(sendEmail, ({ to }) => ({ id: `mail to ${to}` }))
t.onEvent(approval, () => ({ ok: true })) // without it, the wait times out
const run = await t.run(sendEmail, { to: "ada@example.com" })
run.unwrap() // the output, or throws
run.operations // [{ id, name, type, status, attempts }]
run.logs // [{ level, message, data? }]
run.elapsedMs // how long it would have taken
```

Retry delays pass at once, also those of a `RetryAfterError`. A step's own `timeout` takes real time.

`notify` and `onFailure` can't be mocked by name. Stub what they call. In `run.operations` a failed `notify` shows up as the
failed event, and `onFailure` as a step called `$on-failure`.

## Commands

- `npx portask dev` runs tasks locally with a dashboard at `http://127.0.0.1:4400`. It keeps running until it is stopped.
- `npx portask trigger <task> '<json>' [--wait] [--key <text>] [--json]`
- `npx portask runs [run-id] [--task <id>] [--cancel] [--json]`
- `trigger` and `runs` find the project's dev server by themselves. `devServer()` in your app looks for port 4400, so if
  `portask dev` prints another one, set `PORTASK_DEV_URL` as it says.
- Add `--stage <name>` to `trigger` and `runs` to use AWS instead of the dev server.
