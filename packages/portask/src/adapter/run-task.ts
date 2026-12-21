import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { decode, encode, type Json } from "../codec.ts"
import type { FanOutOptions, RunInfo, StepInfo, StepOptions, TaskContext, WaitForEventOptions } from "../context.ts"
import { type Duration, durationToMs } from "../duration.ts"
import {
  deserializeError,
  EventFailedError,
  EventTimeoutError,
  SerializationError,
  StepFailedError,
  StepTimeoutError,
  TaskCallError,
  TaskUsageError,
} from "../errors.ts"
import type { AnyEvent } from "../event.ts"
import { resolveRetry } from "../retry.ts"
import { parse, type Schema } from "../schema.ts"
import type { AnyTask } from "../task.ts"
import {
  type DurableEngine,
  type Envelope,
  type Operation,
  OperationError,
  readEnvelope,
  type StartRequest,
  type StepAttempt,
} from "./engine.ts"

export interface TaskHost {
  readonly engine: DurableEngine
  readonly runId: string
  /** The payload the run was started with. */
  readonly payload: unknown
  /** Starts another run without waiting for it. `task` is for engines that run it in the same process. */
  start(request: StartRequest, task: AnyTask): Promise<{ runId: string }>
}

/** Runs, or replays, one task on an engine. Resolves with its encoded output. */
export async function runTask(task: AnyTask, host: TaskHost): Promise<Json> {
  const envelope = readEnvelope(host.payload)
  const run: RunInfo = {
    id: host.runId,
    taskId: task.id,
    ...(envelope.scheduledAt && { scheduledAt: new Date(envelope.scheduledAt) }),
  }
  const ctx = new Context(task, host, run, host.engine, "")
  const input = await ctx.resolveInput(envelope)
  const output = await task.run(input, ctx)
  ctx.assertIdle()
  return encode(output, `output of task "${task.id}"`)
}

const ONCE = resolveRetry(false)
const MAX_NAME_LENGTH = 100

class Context implements TaskContext {
  readonly run: RunInfo
  readonly #task: AnyTask
  readonly #host: TaskHost
  readonly #engine: DurableEngine
  readonly #scope: string
  readonly #uses = new Map<string, number>()
  #running: string | undefined

  constructor(task: AnyTask, host: TaskHost, run: RunInfo, engine: DurableEngine, scope: string) {
    this.#task = task
    this.#host = host
    this.run = run
    this.#engine = engine
    this.#scope = scope
  }

  get log() {
    return this.#engine.log
  }

  step(name: string, ...args: unknown[]): Promise<any> {
    const [options, fn] = (args.length > 1 ? args : [{}, args[0]]) as [StepOptions, (info: StepInfo) => unknown]
    return this.#operation("step", name, async (op) => {
      const timeoutMs = options.timeout && durationToMs(options.timeout)
      return decode(
        await this.#step(op, resolveRetry(this.#task.retry, options.retry), async (attempt) => {
          const info = { ...attempt, idempotencyKey: this.#keyFor(op) }
          const result = timeoutMs ? await withTimeout(name, options.timeout!, timeoutMs, info, fn) : await fn(info)
          return encode(result, `result of step "${name}"`)
        }),
      )
    })
  }

  sleep(name: string, duration: Duration): Promise<void> {
    return this.#operation("sleep", name, (op) => this.#engine.sleep({ ...op, until: { ms: durationToMs(duration) } }))
  }

  sleepUntil(name: string, date: Date): Promise<void> {
    return this.#operation("sleepUntil", name, (op) => {
      if (Number.isNaN(date.getTime())) throw new TaskUsageError(`ctx.sleepUntil("${name}") got an invalid Date`)
      return this.#engine.sleep({ ...op, until: { date } })
    })
  }

  call(task: AnyTask, input?: unknown): Promise<any> {
    return this.#operation("call", task.id, async (op) => {
      try {
        const payload = envelopeFor(task, input)
        return decode(await this.#engine.call({ ...op, taskId: task.id, task, payload }))
      } catch (error) {
        if (error instanceof OperationError) throw new TaskCallError(task.id, deserializeError(error.error))
        throw error
      }
    })
  }

  start(task: AnyTask, input?: unknown): Promise<any> {
    return this.#operation("start", task.id, async (op) => {
      const payload = envelopeFor(task, input)
      const id = await this.#step(op, resolveRetry(this.#task.retry), async () => {
        // Keyed by this operation, so a repeated attempt finds the run it already started.
        const request = { taskId: task.id, payload, idempotencyKey: this.#keyFor(op) }
        return (await this.#host.start(request, task)).runId
      })
      return { id, taskId: task.id }
    })
  }

  waitForEvent(name: string, event: AnyEvent, options: WaitForEventOptions): Promise<any> {
    return this.#operation("waitForEvent", name, async (op) => {
      const { notify } = options
      let payload: Json
      try {
        payload = await this.#engine.event({
          ...op,
          eventId: event.id,
          timeoutMs: durationToMs(options.timeout),
          retry: resolveRetry(this.#task.retry),
          notify: notify && (async (token) => void (await notify(token))),
        })
      } catch (error) {
        if (!(error instanceof OperationError)) throw error
        if (error.reason === "timed-out") throw new EventTimeoutError(event.id)
        throw new EventFailedError(event.id, deserializeError(error.error))
      }
      return this.#parse(event.schema, payload, `payload for event "${event.id}"`, op.id)
    })
  }

  all(name: string, branches: readonly ((ctx: TaskContext) => Promise<unknown>)[], options?: FanOutOptions) {
    return this.#fanOut("all", name, branches, options) as Promise<any>
  }

  map(
    name: string,
    items: readonly any[],
    fn: (item: any, ctx: TaskContext, index: number) => Promise<unknown>,
    options?: FanOutOptions,
  ) {
    const branches = items.map((item, index) => (ctx: TaskContext) => fn(item, ctx, index))
    return this.#fanOut("map", name, branches, options) as Promise<any>
  }

  now(): Promise<Date> {
    return this.#operation("now", "$now", async (op) =>
      decode(await this.#step(op, ONCE, async () => encode(new Date()))),
    ) as Promise<Date>
  }

  uuid(): Promise<string> {
    return this.#operation("uuid", "$uuid", (op) =>
      this.#step(op, ONCE, async () => crypto.randomUUID()),
    ) as Promise<string>
  }

  async resolveInput(envelope: Envelope): Promise<unknown> {
    const { input: schema, schedule } = this.#task
    if (!schema) return undefined
    let json = envelope.input
    if (json === undefined && envelope.scheduledAt && schedule) {
      const { input } = schedule
      const scheduledAt = new Date(envelope.scheduledAt)
      json =
        typeof input === "function"
          ? await this.#step({ id: "$schedule-input", name: "$schedule-input" }, ONCE, async () =>
              encode(await input({ scheduledAt }), "schedule input"),
            )
          : encode(input, "schedule input")
    }
    return this.#parse(schema, json ?? encode(undefined), `input for task "${this.#task.id}"`, "$input")
  }

  assertIdle(): void {
    if (this.#running) {
      throw new TaskUsageError(`${this.#running} was still running when its function returned. Add "await".`)
    }
  }

  /** Names the operation and makes sure it is the only one running on this context. */
  async #operation<T>(method: string, name: string, run: (op: Operation) => Promise<T>): Promise<T> {
    const internal = method === "now" || method === "uuid"
    const label = internal ? `ctx.${method}()` : `ctx.${method}("${name}")`
    if (this.#running) {
      throw new TaskUsageError(
        `${label} was called while ${this.#running} was still running. ` +
          `If you forgot "await", add it. To run both at once, use ctx.all. ` +
          "Inside a branch, use the ctx it is given; inside a step, don't use ctx.",
      )
    }
    if (!internal && (!name || name.startsWith("$") || name.length > MAX_NAME_LENGTH)) {
      throw new TaskUsageError(
        `${label} needs a name of 1 to ${MAX_NAME_LENGTH} characters that doesn't start with "$"`,
      )
    }
    const use = (this.#uses.get(name) ?? 0) + 1
    this.#uses.set(name, use)
    const key = name.replace(/[%/#]/g, encodeURIComponent)
    this.#running = label
    try {
      return await run({ id: `${this.#scope}${key}${use > 1 ? `#${use}` : ""}`, name })
    } finally {
      this.#running = undefined
    }
  }

  async #step(op: Operation, retry: typeof ONCE, execute: (attempt: StepAttempt) => Promise<Json>): Promise<Json> {
    try {
      return await this.#engine.step({ ...op, retry, execute })
    } catch (error) {
      if (error instanceof OperationError) throw new StepFailedError(op.name, deserializeError(error.error))
      throw error
    }
  }

  async #fanOut(
    method: string,
    name: string,
    functions: readonly ((ctx: TaskContext) => Promise<unknown>)[],
    { concurrency = Number.POSITIVE_INFINITY }: FanOutOptions = {},
  ): Promise<unknown[]> {
    return this.#operation(method, name, async (op) => {
      if (!(concurrency >= 1)) throw new TaskUsageError(`ctx.${method}("${name}") needs a concurrency of at least 1`)
      if (functions.length === 0) return []
      const branches = functions.map((fn, index) => ({
        id: `${op.id}/${index}`,
        name: `${name}[${index}]`,
        run: async (engine: DurableEngine) => {
          const child = new Context(this.#task, this.#host, this.run, engine, `${op.id}/${index}/`)
          const result = await fn(child)
          child.assertIdle()
          return encode(result, `result of branch ${index} of ctx.${method}("${name}")`)
        },
      }))
      try {
        return (await this.#engine.fanOut({ ...op, concurrency, branches })).map(decode)
      } catch (error) {
        if (error instanceof OperationError) throw deserializeError(error.error)
        throw error
      }
    })
  }

  /**
   * Validates a stored value. A schema can add defaults such as "now", so when parsing changes the
   * value, the result is recorded and later replays read that instead.
   */
  async #parse(schema: Schema, json: Json, what: string, id: string): Promise<unknown> {
    const parsed = await parse(schema, decode(json), what)
    let encoded: Json
    try {
      encoded = encode(parsed, what)
    } catch (error) {
      // A transform may produce something that can't be stored, such as a URL. Parse it every time.
      if (error instanceof SerializationError) return parsed
      throw error
    }
    if (isDeepStrictEqual(encoded, json)) return parsed
    return decode(await this.#step({ id: `${id}:parsed`, name: "$parse" }, ONCE, async () => encoded))
  }

  #keyFor(op: Operation): string {
    return createHash("sha256").update(`${this.run.id}/${op.id}`).digest("hex").slice(0, 40)
  }
}

function envelopeFor(task: AnyTask, input: unknown): Envelope {
  return input === undefined ? { portask: 1 } : { portask: 1, input: encode(input, `input for task "${task.id}"`) }
}

async function withTimeout(
  name: string,
  timeout: Duration,
  timeoutMs: number,
  info: StepInfo,
  fn: (info: StepInfo) => unknown,
): Promise<unknown> {
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new StepTimeoutError(`Step "${name}" took longer than ${timeout}`)
      controller.abort(error)
      reject(error)
    }, timeoutMs)
  })
  try {
    return await Promise.race([fn({ ...info, signal: AbortSignal.any([info.signal, controller.signal]) }), expired])
  } finally {
    clearTimeout(timer)
  }
}
