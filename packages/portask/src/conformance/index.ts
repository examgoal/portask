import assert from "node:assert/strict"
import type { Envelope } from "../adapter/engine.ts"
import { decode, encode, type Json } from "../codec.ts"
import { deserializeError, NonRetryableError, type SerializedError, StepFailedError, TaskCallError } from "../errors.ts"
import { event } from "../event.ts"
import { type Schema, unchecked } from "../schema.ts"
import { type AnyTask, task } from "../task.ts"

export type ConformanceOutcome = { status: "completed"; output: Json } | { status: "failed"; error: SerializedError }

export interface ConformanceRequest {
  /** The task to run. */
  task: AnyTask
  /** Every task that must be available, `task` included. */
  tasks: readonly AnyTask[]
  payload: Envelope
  /** What to answer when a wait for this event starts. Leave other waits to time out. */
  events: Readonly<Record<string, { payload: Json } | { error: SerializedError }>>
}

export interface ConformanceCase {
  readonly name: string
  /** Runs the case on an engine, given a function that runs one task to the end. */
  run(execute: (request: ConformanceRequest) => Promise<ConformanceOutcome>): Promise<void>
}

interface Scenario {
  task: AnyTask
  others?: AnyTask[]
  input?: unknown
  events?: ConformanceRequest["events"]
  output?: unknown
  check?: (outcome: ConformanceOutcome) => void
}

const define = (name: string, create: () => Scenario): ConformanceCase => ({
  name,
  async run(execute) {
    const { task, others = [], input, events = {}, check, ...expected } = create()
    const outcome = await execute({
      task,
      tasks: [task, ...others],
      payload: input === undefined ? { portask: 1 } : { portask: 1, input: encode(input) },
      events,
    })
    if ("output" in expected) assert.deepEqual(outputOf(outcome), expected.output)
    check?.(outcome)
  },
})

function outputOf(outcome: ConformanceOutcome): any {
  if (outcome.status === "failed") throw deserializeError(outcome.error)
  return decode(outcome.output)
}

function errorOf(outcome: ConformanceOutcome): SerializedError {
  assert.equal(outcome.status, "failed")
  return (outcome as { error: SerializedError }).error
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const signal = event({ id: "signal", schema: unchecked<{ n: number }>() })

class CardDeclined extends Error {
  override name = "CardDeclined"
}

/** Scenarios that every engine must pass. Each one is independent, so they can run in any order. */
export const conformanceCases: readonly ConformanceCase[] = [
  define("returns rich values unchanged", () => {
    const value = {
      date: new Date("2026-01-02T03:04:05.678Z"),
      map: new Map([["a", new Set([1, 2])]]),
      big: 12345678901234567890n,
      bytes: new Uint8Array([0, 127, 255]),
      buffer: Buffer.from("text"),
      list: [1, undefined, null, Number.NaN],
      nested: { $portask: "not a tag" },
    }
    return {
      task: task({ id: "rich", run: async (_, ctx) => ctx.step("make", () => value) }),
      output: value,
    }
  }),

  define("passes input to the task", () => ({
    task: task({ id: "input", input: unchecked<{ at: Date }>(), run: async ({ at }) => at.getTime() }),
    input: { at: new Date(5) },
    output: 5,
  })),

  define("supports steps and tasks without a result", () => ({
    task: task({
      id: "void",
      run: async (_, ctx) => {
        await ctx.step("nothing", () => {})
        await ctx.sleep("wait", "1s")
      },
    }),
    output: undefined,
  })),

  define("runs a finished step only once across replays", () => {
    let calls = 0
    return {
      task: task({
        id: "once",
        run: async (_, ctx) => {
          const first = await ctx.step("count", () => ++calls)
          await ctx.sleep("wait", "1h")
          const second = await ctx.step("count again", () => ++calls)
          return [first, second]
        },
      }),
      output: [1, 2],
      check: () => assert.equal(calls, 2),
    }
  }),

  define("keeps operations with the same name apart", () => ({
    task: task({
      id: "same-name",
      run: async (_, ctx) => {
        const seen: number[] = []
        for (let i = 0; i < 3; i++) {
          seen.push(await ctx.step("load", () => i * 10))
          await ctx.sleep("wait", "1s")
        }
        return seen
      },
    }),
    output: [0, 10, 20],
  })),

  define("retries a failing step and counts attempts", () => ({
    task: task({
      id: "retry",
      retry: { maxAttempts: 4 },
      run: async (_, ctx) =>
        ctx.step("flaky", ({ attempt }) => {
          if (attempt < 3) throw new Error(`attempt ${attempt}`)
          return attempt
        }),
    }),
    output: 3,
  })),

  define("throws StepFailedError with the cause when attempts run out", () => {
    let attempts = 0
    return {
      task: task({
        id: "exhausted",
        retry: { maxAttempts: 2 },
        run: async (_, ctx) => {
          try {
            await ctx.step("charge", () => {
              attempts++
              throw new CardDeclined("no funds")
            })
            return "unreachable"
          } catch (error) {
            // The same on the first pass and on the replay after this sleep.
            await ctx.sleep("wait", "1s")
            assert.ok(error instanceof StepFailedError)
            return [error.name, error.step, error.cause.name, error.cause.message]
          }
        },
      }),
      output: ["StepFailedError", "charge", "CardDeclined", "no funds"],
      check: () => assert.equal(attempts, 2),
    }
  }),

  define("does not retry NonRetryableError", () => {
    let attempts = 0
    return {
      task: task({
        id: "non-retryable",
        run: async (_, ctx) =>
          ctx.step("stop", () => {
            attempts++
            throw new NonRetryableError("bad request")
          }),
      }),
      check: (outcome) => {
        assert.equal(attempts, 1)
        assert.equal(errorOf(outcome).name, "StepFailedError")
        assert.equal(errorOf(outcome).cause?.name, "NonRetryableError")
      },
    }
  }),

  define("fails an attempt that exceeds its timeout, then retries", () => {
    let aborted = false
    return {
      task: task({
        id: "step-timeout",
        run: async (_, ctx) =>
          ctx.step("slow", { timeout: "20ms" }, async ({ attempt, signal }) => {
            if (attempt > 1) return attempt
            signal.addEventListener("abort", () => (aborted = true))
            await new Promise(() => {})
            return attempt
          }),
      }),
      output: 2,
      check: () => assert.ok(aborted, "the signal was not aborted"),
    }
  }),

  define("gives each step a stable idempotency key", () => {
    const keys: string[] = []
    return {
      task: task({
        id: "keys",
        run: async (_, ctx) => {
          await ctx.step("a", ({ attempt, idempotencyKey }) => {
            keys.push(idempotencyKey)
            if (attempt === 1) throw new Error("again")
          })
          await ctx.step("b", ({ idempotencyKey }) => void keys.push(idempotencyKey))
        },
      }),
      output: undefined,
      check: () => {
        assert.equal(keys.length, 3)
        assert.equal(keys[0], keys[1])
        assert.notEqual(keys[1], keys[2])
      },
    }
  }),

  define("allows async work between operations", () => ({
    task: task({
      id: "between",
      run: async (_, ctx) => {
        const a = await ctx.step("a", () => 1)
        await pause(15)
        const b = await ctx.step("b", () => 2)
        await pause(15)
        await ctx.sleep("wait", "1s")
        await pause(15)
        return a + b
      },
    }),
    output: 3,
  })),

  define("returns the same time and uuid on every replay", () => {
    const seen = new Set<string>()
    return {
      task: task({
        id: "stable",
        run: async (_, ctx) => {
          seen.add(`${(await ctx.now()).getTime()} ${await ctx.uuid()}`)
          await ctx.sleep("wait", "1m")
        },
      }),
      output: undefined,
      check: () => assert.equal(seen.size, 1),
    }
  }),

  define("keeps defaults added by the input schema across replays", () => {
    const seen = new Set<string>()
    const schema: Schema<object, { id: string }> = {
      "~standard": { version: 1, vendor: "test", validate: () => ({ value: { id: crypto.randomUUID() } }) },
    }
    return {
      task: task({
        id: "defaults",
        input: schema,
        run: async ({ id }, ctx) => {
          seen.add(id)
          await ctx.sleep("wait", "1m")
        },
      }),
      input: {},
      output: undefined,
      check: () => assert.equal(seen.size, 1),
    }
  }),

  define("validates input and events only once", () => {
    const seen = new Map<string, number>()
    const once = (what: string): Schema<{ n: number }> => ({
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) => {
          const uses = (seen.get(what) ?? 0) + 1
          seen.set(what, uses)
          // Like a check that a date is in the future: true at first, but not after a long wait.
          return uses > 1 ? { issues: [{ message: "Too late" }] } : { value: value as { n: number } }
        },
      },
    })
    return {
      task: task({
        id: "validate-once",
        input: once("input"),
        run: async ({ n }, ctx) => {
          await ctx.sleep("first", "1h")
          const answer = await ctx.waitForEvent("wait", event({ id: "checked", schema: once("event") }), {
            timeout: "1h",
          })
          await ctx.sleep("second", "1h")
          return n + answer.n
        },
      }),
      input: { n: 1 },
      events: { checked: { payload: { n: 2 } } },
      output: 3,
    }
  }),

  define("fails the run when the input is invalid", () => {
    const schema: Schema<unknown, never> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: async () => ({ issues: [{ message: "Required", path: ["user", { key: "id" }] }] }),
      },
    }
    return {
      task: task({ id: "invalid", input: schema, run: async () => "unreachable" }),
      input: {},
      check: (outcome) => {
        const { name, message } = errorOf(outcome)
        assert.equal(name, "ValidationError")
        assert.match(message, /user\.id: Required/)
      },
    }
  }),

  define("reports an uncaught error with its details", () => ({
    task: task({
      id: "uncaught",
      run: async (_, ctx) => {
        await ctx.sleep("wait", "1s")
        throw new CardDeclined("no funds", { cause: new Error("bank said no") })
      },
    }),
    check: (outcome) => {
      const { name, message, cause } = errorOf(outcome)
      assert.deepEqual([name, message, cause?.message], ["CardDeclined", "no funds", "bank said no"])
    },
  })),

  define("runs branches at the same time and keeps their order", () => {
    let running = 0
    let peak = 0
    const branch = (ms: number, value: string) => async (ctx: import("../context.ts").TaskContext) => {
      await ctx.step("work", async () => {
        peak = Math.max(peak, ++running)
        await pause(ms)
        running--
      })
      await ctx.sleep("wait", "1s")
      return value
    }
    return {
      task: task({ id: "all", run: async (_, ctx) => ctx.all("both", [branch(40, "slow"), branch(10, "fast")]) }),
      output: ["slow", "fast"],
      check: () => assert.equal(peak, 2),
    }
  }),

  define("limits concurrency in map", () => {
    let running = 0
    let peak = 0
    return {
      task: task({
        id: "map",
        run: async (_, ctx) =>
          ctx.map(
            "items",
            [1, 2, 3, 4, 5],
            (item, ctx, index) =>
              ctx.step("work", async () => {
                peak = Math.max(peak, ++running)
                await pause(10)
                running--
                return item * 10 + index
              }),
            { concurrency: 2 },
          ),
      }),
      output: [10, 21, 32, 43, 54],
      check: () => assert.equal(peak, 2),
    }
  }),

  define("supports empty and nested fan-outs", () => ({
    task: task({
      id: "nested",
      run: async (_, ctx) => {
        const none = await ctx.map("none", [] as number[], async (n) => n)
        const grid = await ctx.map("rows", [1, 2], (row, ctx) =>
          ctx.map("cells", [1, 2], async (cell, ctx) => {
            await ctx.sleep("wait", "1s")
            return ctx.step("multiply", () => row * cell)
          }),
        )
        return { none, grid }
      },
    }),
    output: {
      none: [],
      grid: [
        [1, 2],
        [2, 4],
      ],
    },
  })),

  define("throws a branch's own error from a fan-out", () => ({
    task: task({
      id: "branch-fails",
      retry: false,
      run: async (_, ctx) => {
        try {
          await ctx.all("both", [
            async (ctx) => ctx.sleep("long", "300d"),
            async (ctx) => {
              await ctx.step("fail", () => {
                throw new CardDeclined("no funds")
              })
            },
          ])
          return "unreachable"
        } catch (error) {
          await ctx.sleep("wait", "1s")
          assert.ok(error instanceof StepFailedError)
          return error.cause.name
        }
      },
    }),
    output: "CardDeclined",
  })),

  define("forgets what the other branches of a failed fan-out waited for", () => ({
    task: task({
      id: "abandoned-branch",
      retry: false,
      run: async (_, ctx) => {
        const failed = await ctx
          .all("both", [
            async (ctx) => ctx.sleep("short", "1h"),
            async (ctx) =>
              ctx.step("fail", () => {
                throw new Error("no")
              }),
          ])
          .catch(() => "failed")
        // Longer than the wait that was left behind.
        await ctx.sleep("long", "3h")
        return failed
      },
    }),
    output: "failed",
  })),

  define("retries and reports errors with very long messages", () => {
    let attempts = 0
    return {
      task: task({
        id: "long-error",
        retry: { maxAttempts: 2, initialDelay: "1s" },
        run: async (_, ctx) => {
          try {
            return await ctx.step("fail", () => {
              attempts++
              throw new Error(`response: ${"x".repeat(900_000)}`)
            })
          } catch (error) {
            return (error as StepFailedError).cause.message.slice(0, 12)
          }
        },
      }),
      output: "response: xx",
      check: () => assert.equal(attempts, 2),
    }
  }),

  define("keeps the codes that tell errors apart", () => ({
    task: task({
      id: "error-codes",
      retry: false,
      run: async (_, ctx) => {
        const error = await ctx
          .step("fail", () => {
            throw Object.assign(new CardDeclined("no funds"), { code: "card_declined", status: 402, secret: "s" })
          })
          .catch((error: StepFailedError) => error.cause as Error & { code?: string; status?: number })
        // The same on the first pass and on the replay after this sleep.
        await ctx.sleep("wait", "1s")
        return [error.name, error.code, error.status, "secret" in error]
      },
    }),
    output: ["CardDeclined", "card_declined", 402, false],
  })),

  define("calls onFailure once, with retries, and still fails", () => {
    const calls: unknown[] = []
    return {
      task: task({
        id: "on-failure",
        input: unchecked<{ n: number }>(),
        onFailure: ({ error, input, run }) => {
          calls.push([error.message, input?.n, run.taskId])
          if (calls.length === 1) throw new Error("try again")
        },
        run: async (_, ctx) => {
          await ctx.sleep("wait", "1s")
          throw new CardDeclined("no funds")
        },
      }),
      input: { n: 1 },
      check: (outcome) => {
        assert.equal(errorOf(outcome).name, "CardDeclined")
        const call = ["no funds", 1, "on-failure"]
        assert.deepEqual(calls, [call, call])
      },
    }
  }),

  define("reports the original error when onFailure fails too", () => ({
    task: task({
      id: "on-failure-fails",
      retry: false,
      onFailure: () => {
        throw new Error("the alert failed")
      },
      run: async () => {
        throw new CardDeclined("no funds")
      },
    }),
    check: (outcome) => assert.equal(errorOf(outcome).name, "CardDeclined"),
  })),

  define("replays large branch results", () => {
    const size = 400_000
    let calls = 0
    return {
      task: task({
        id: "large",
        run: async (_, ctx) => {
          const [text] = await ctx.all("big", [
            (ctx) =>
              ctx.step("make", () => {
                calls++
                return "x".repeat(size)
              }),
          ])
          await ctx.sleep("wait", "1s")
          return text.length
        },
      }),
      output: size,
      check: () => assert.equal(calls, 1),
    }
  }),

  define("calls another task and returns its output", () => {
    const child = task({
      id: "child",
      input: unchecked<{ n: bigint }>(),
      run: async ({ n }, ctx) => {
        await ctx.sleep("wait", "1h")
        return { doubled: n * 2n }
      },
    })
    return {
      task: task({ id: "parent", run: async (_, ctx) => (await ctx.call(child, { n: 21n })).doubled }),
      others: [child],
      output: 42n,
    }
  }),

  define("throws TaskCallError with the cause when a called task fails", () => {
    const child = task({
      id: "failing-child",
      run: async (): Promise<string> => {
        throw new CardDeclined("no funds")
      },
    })
    return {
      task: task({
        id: "parent-of-failing",
        run: async (_, ctx) => {
          try {
            return await ctx.call(child)
          } catch (error) {
            await ctx.sleep("wait", "1s")
            assert.ok(error instanceof TaskCallError)
            return [error.taskId, error.cause.name, error.cause.message]
          }
        },
      }),
      others: [child],
      output: ["failing-child", "CardDeclined", "no funds"],
    }
  }),

  define("starts another task without waiting for it", () => {
    const child = task({ id: "background", run: async () => "ignored" })
    return {
      task: task({
        id: "starter",
        run: async (_, ctx) => {
          const { id, taskId } = await ctx.start(child)
          return [typeof id, id.length > 0, taskId]
        },
      }),
      others: [child],
      output: ["string", true, "background"],
    }
  }),

  define("resumes with an event's payload", () => {
    const tokens = new Set<string>()
    return {
      task: task({
        id: "event",
        run: async (_, ctx) => {
          const { n } = await ctx.waitForEvent("wait", signal, {
            timeout: "1d",
            notify: (token) => void tokens.add(token),
          })
          await ctx.sleep("after", "1s")
          return n
        },
      }),
      events: { signal: { payload: encode({ n: 7 }) } },
      output: 7,
      check: () => assert.equal(tokens.size, 1),
    }
  }),

  define("throws EventTimeoutError when no event arrives", () => ({
    task: task({
      id: "event-timeout",
      run: async (_, ctx) => {
        try {
          // Short, because AWS's local runner waits for event timeouts in real time.
          await ctx.waitForEvent("wait", signal, { timeout: "1s" })
          return "unreachable"
        } catch (error) {
          await ctx.sleep("after", "1s")
          return (error as Error).name
        }
      },
    }),
    output: "EventTimeoutError",
  })),

  define("throws EventFailedError when the event is failed", () => ({
    task: task({
      id: "event-failed",
      run: async (_, ctx) => {
        try {
          await ctx.waitForEvent("wait", signal, { timeout: "2h" })
          return "unreachable"
        } catch (error) {
          await ctx.sleep("after", "1s")
          return [(error as Error).name, ((error as Error).cause as Error).message]
        }
      },
    }),
    events: { signal: { error: { name: "Error", message: "rejected" } } },
    output: ["EventFailedError", "rejected"],
  })),

  define("rejects overlapping operations with a fix", () => ({
    task: task({
      id: "overlap",
      run: async (_, ctx) => {
        const first = ctx.step("a", () => pause(20))
        first.catch(() => {})
        await ctx.step("b", () => {})
      },
    }),
    check: (outcome) => {
      const { name, message } = errorOf(outcome)
      assert.equal(name, "TaskUsageError")
      assert.match(message, /ctx\.step\("b"\) was called while ctx\.step\("a"\) was still running.*ctx\.all/)
    },
  })),
]
