import { PARSE } from "../adapter/run-task.ts"
import { type Client, createClient, type FinishedRun, type TriggerOptions } from "../client.ts"
import { encode, type Json } from "../codec.ts"
import type { AnyEvent, EventInput } from "../event.ts"
import { VirtualClock } from "../local/clock.ts"
import { LocalRuntime } from "../local/runtime.ts"
import { type LogLine, MemoryStore, type OperationType } from "../local/store.ts"
import type { AnyTask, InputArgs, TaskInput, TaskOutput } from "../task.ts"

type Awaitable<T> = T | Promise<T>

export interface TestRunnerOptions {
  /** What time it is when the test starts. Default: the current time. */
  now?: Date
}

/** One recorded operation of a run. */
export interface TestOperation {
  readonly id: string
  readonly name: string
  readonly type: OperationType
  readonly status: "completed" | "failed" | "unfinished"
  readonly attempts: number
}

export type TestRun<Output, Id extends string = string> = FinishedRun<Output, Id> & {
  /** Returns the output, or throws the error the run failed with. */
  unwrap(): Output
  /** Everything the task did, in order. */
  readonly operations: readonly TestOperation[]
  readonly logs: readonly Pick<LogLine, "level" | "message" | "data">[]
  /** How long the run would have taken in real time, in milliseconds. */
  readonly elapsedMs: number
}

export interface TestRunner {
  /** Runs a task to the end. Sleeps, retry delays and event timeouts pass instantly. */
  run<T extends AnyTask>(
    task: T,
    ...args: [...InputArgs<TaskInput<T>>, options?: TriggerOptions]
  ): Promise<TestRun<TaskOutput<T>, T["id"]>>
  /** Replaces a task that the task under test calls or starts. The input is still validated. */
  mockTask<T extends AnyTask>(task: T, fn: (input: Parameters<T["run"]>[0]) => Awaitable<TaskOutput<T>>): TestRunner
  /** Replaces the function of every step with this name. */
  mockStep(name: string, fn: () => unknown): TestRunner
  /** Completes each wait for this event. Without it, the wait times out. */
  onEvent<E extends AnyEvent>(event: E, fn: (token: string) => Awaitable<EventInput<E>>): TestRunner
}

/**
 * Creates a runner for unit tests. Nothing is stored and no real time passes.
 *
 * @example
 * const t = createTestRunner()
 * t.mockTask(sendEmail, () => ({ id: "mail-1" }))
 * t.onEvent(approval, () => ({ ok: true }))
 * const run = await t.run(onboard, { userId: "u1" })
 * expect(run.unwrap()).toEqual({ ok: true, mailId: "mail-1" })
 */
export function createTestRunner({ now = new Date() }: TestRunnerOptions = {}): TestRunner {
  const mockedTasks = new Map<string, AnyTask>()
  const mockedSteps = new Map<string, () => Promise<Json>>()
  const responders = new Map<string, (token: string) => unknown>()

  const runner: TestRunner = {
    mockTask(task, fn) {
      mockedTasks.set(task.id, { ...task, run: async (input: never) => fn(input), onFailure: undefined })
      return runner
    },
    mockStep(name, fn) {
      mockedSteps.set(name, async () => encode(await fn(), `result of mocked step "${name}"`))
      return runner
    },
    onEvent(event, fn) {
      responders.set(event.id, fn)
      return runner
    },
    async run(task: AnyTask, ...args: unknown[]): Promise<any> {
      const store = new MemoryStore()
      const clock = new VirtualClock(now)
      const runtime = new LocalRuntime({
        tasks: [...new Map([...mockedTasks, [task.id, task]]).values()],
        store,
        clock,
        random: () => 0.5,
        allowUnlisted: true,
        mockStep: (name) =>
          // ctx.now() has to follow the virtual clock.
          name === "$now" ? async () => encode(new Date(clock.now())) : mockedSteps.get(name),
      })
      const client: Client<Record<never, never>> = createClient(runtime)

      /** Answers events that are being waited for. Returns whether there were any. */
      const respond = async (): Promise<boolean> => {
        const waiting = store
          .listRuns({ status: "running" })
          .flatMap((run) => store.getOperations(run.id))
          .filter((op) => op.type === "event" && op.status === "waiting" && op.notified && !op.arrived)
          .filter((op) => responders.has(op.eventId!))
        for (const { eventId, token } of waiting) {
          const payload = await responders.get(eventId!)!(token!)
          await runtime.completeEvent(token!, encode(payload, `payload for event "${eventId}"`))
        }
        return waiting.length > 0
      }

      try {
        const handle = await client.trigger(task, ...(args as [any, any]))
        while (true) {
          await runtime.idle()
          const run = await client.runs.get(handle)
          if (run.status !== "running") {
            return {
              ...run,
              unwrap() {
                if (run.status === "completed") return run.output
                throw run.error
              },
              operations: store
                .getOperations(run.id)
                .filter(({ name }) => name !== PARSE)
                .map(({ id, name, type, status, attempt }) => ({
                  id,
                  name,
                  type,
                  status: status === "completed" || status === "failed" ? status : "unfinished",
                  attempts: attempt,
                })),
              logs: store
                .getLogs(run.id)
                .map(({ level, message, data }) => ({ level, message, ...(data && { data }) })),
              elapsedMs: run.endedAt.getTime() - run.startedAt.getTime(),
            }
          }
          if (!(await respond())) clock.advance()
        }
      } finally {
        runtime.close()
      }
    },
  }
  return runner
}
