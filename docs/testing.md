# Testing

`portask/testing` runs a task in memory with a virtual clock. Sleeps, retries and timeouts pass instantly, and the task
is replayed as it is in production. It works with any test framework.

```ts
import { createTestRunner } from "portask/testing"
import { expect, it } from "vitest"
import { approval, onboard, sendEmail } from "../src/tasks/onboarding"

it("welcomes an approved user", async () => {
  const t = createTestRunner()
  t.onEvent(approval, () => ({ ok: true }))
  t.mockTask(sendEmail, () => ({ id: "mail-1" }))
  t.mockStep("load user", () => ({ id: "u1", email: "ada@example.com" }))

  const run = await t.run(onboard, { userId: "u1" })

  expect(run.unwrap()).toEqual({ status: "onboarded", mailId: "mail-1" })
})
```

|                             |                                                                       |
| --------------------------- | --------------------------------------------------------------------- |
| `createTestRunner({ now })` | `now` sets the virtual clock's start                                  |
| `run(task, input)`          | Runs a task to its end                                                |
| `mockTask(task, fn)`        | Replaces a task that is called or started. Its input is still checked |
| `mockStep(name, fn)`        | Replaces the function of every step with this name                    |
| `onEvent(event, fn)`        | Answers each wait for the event. Without it, the wait times out       |

A run has the client's `status`, `output` and `error`, and:

- `unwrap()` returns the output, or throws the run's error
- `operations` lists what the task did, with the number of attempts
- `logs` holds the lines from `ctx.log`
- `elapsedMs` is how long the run would have taken in real time

```ts
const run = await t.run(onboard, { userId: "nobody" })
expect(run.status).toBe("failed")
expect(run.operations.find(({ name }) => name === "load user")?.attempts).toBe(3)
```

Clock-based code inside a step still sees the real time. Use `ctx.now()` in the task to follow the virtual clock.
