import type { CallRequest, Envelope, PublishRequest, SendRequest, StartRequest } from "../adapter/engine.ts"
import { encode, type Json } from "../codec.ts"
import type { Logger } from "../context.ts"
import {
  deserializeError,
  isNonRetryable,
  NotFoundError,
  PortaskError,
  type SerializedError,
  serializeError,
} from "../errors.ts"
import type { AnyFn, AnyFunction, AnyQueue, AnyTopic } from "../functions/define.ts"
import { type FunctionHost, runFn, runHttp, runQueue, runSubscriber } from "../functions/handle.ts"
import { type AnyHttp, checkRoutes, matchRoute } from "../functions/http.ts"
import { type Clock, systemClock } from "./clock.ts"
import type { LogLine } from "./store.ts"

export type CallLog = Pick<LogLine, "level" | "message" | "data" | "at">

/** One call of a function. */
export interface FunctionCall {
  readonly id: string
  readonly functionId: string
  readonly kind: AnyFunction["kind"]
  status: "running" | "completed" | "retrying" | "failed"
  readonly attempt: number
  readonly startedAt: number
  endedAt?: number
  /** The input or message. For `http`, the method and path. */
  readonly input?: Json
  /** The result. For `http`, the status code. */
  output?: Json
  error?: SerializedError
  readonly logs: CallLog[]
}

export interface LocalFunctionsOptions {
  functions?: Iterable<AnyFunction>
  /** Topics without a subscriber. Those with one are known from it. */
  topics?: Iterable<AnyTopic>
  clock?: Clock
  random?: () => number
  start(request: StartRequest): Promise<{ runId: string }>
  /** Called when a call starts and when it ends. */
  onCall?: (call: FunctionCall) => void
  onCallLog?: (call: FunctionCall, line: CallLog) => void
}

const KEPT_CALLS = 200
/** When Lambda calls a function again that nothing waits for. */
const ASYNC_DELAYS_MS = [60_000, 120_000]
const DEFAULT_BATCHES = 10

interface Waiting {
  message: Json
  attempt: number
}

/** Runs plain functions in this process: routes requests, and delivers messages with their retries. */
export class LocalFunctions {
  readonly #options: LocalFunctionsOptions
  readonly #clock: Clock
  readonly #timers = new Set<() => void>()
  readonly #waiting = new Map<string, Waiting[]>()
  readonly #active = new Map<string, number>()
  #functions = new Map<string, AnyFunction>()
  #topics = new Map<string, AnyTopic>()
  #calls: FunctionCall[] = []
  #running = 0
  #idleWaiters: (() => void)[] = []
  #closed = false

  constructor(options: LocalFunctionsOptions) {
    this.#options = options
    this.#clock = options.clock ?? systemClock
    this.set(options.functions ?? [], options.topics)
  }

  /** Swaps in reloaded functions. Messages that are waiting go to the new ones. */
  set(functions: Iterable<AnyFunction>, topics: Iterable<AnyTopic> = []): void {
    const next = new Map<string, AnyFunction>()
    for (const fn of functions) {
      const other = next.get(fn.id)
      if (other && other !== fn) throw new PortaskError(`Two functions have the id "${fn.id}"`)
      next.set(fn.id, fn)
    }
    checkRoutes([...next.values()].filter((fn): fn is AnyHttp => fn.kind === "http"))
    this.#functions = next
    const subscribed = [...next.values()].flatMap((fn) => (fn.kind === "subscriber" ? [fn.topic as AnyTopic] : []))
    this.#topics = new Map([...topics, ...subscribed].map((topic) => [topic.id, topic]))
  }

  get functions(): AnyFunction[] {
    return [...this.#functions.values()]
  }

  get topics(): AnyTopic[] {
    return [...this.#topics.values()]
  }

  /** The latest calls, newest first. */
  get calls(): readonly FunctionCall[] {
    return this.#calls
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname, search } = new URL(request.url)
    const routes = this.functions.filter((fn): fn is AnyHttp => fn.kind === "http")
    const match = matchRoute(routes, request.method, pathname)
    // What API Gateway answers.
    if (!match) return Response.json({ message: "Not Found" }, { status: 404 })
    const input = { method: request.method, path: pathname + search }
    return this.#track(match.fn, 1, input, async (call, host) => {
      const response = await runHttp(match.fn, request, match.params, host)
      call.output = response.status
      call.status = response.status >= 500 ? "failed" : "completed"
      return response
    })
  }

  async publish({ topicId, message }: PublishRequest): Promise<void> {
    if (!this.#topics.has(topicId)) throw new NotFoundError(`There is no topic "${topicId}"`)
    for (const fn of this.functions) {
      if (fn.kind === "subscriber" && (fn.topic as AnyTopic).id === topicId) this.#deliver(fn.id, { input: message })
    }
  }

  async send({ queueId, message, delaySeconds = 0 }: SendRequest): Promise<void> {
    if (this.#functions.get(queueId)?.kind !== "queue") throw new NotFoundError(`There is no queue "${queueId}"`)
    this.#later(delaySeconds * 1_000, () => this.#enqueue(queueId, { message, attempt: 1 }))
  }

  async call({ functionId, payload }: CallRequest): Promise<Json> {
    return this.#callFn(this.#fn(functionId), payload, 1).catch((error) => {
      // As a client gets it from a platform: rebuilt from its record.
      throw deserializeError(serializeError(error))
    })
  }

  /** Calls a function without waiting for it, as a schedule or an event does. */
  async trigger({ functionId, payload }: CallRequest): Promise<void> {
    this.#deliver(this.#fn(functionId).id, payload)
  }

  /** Resolves when no function is running. Delayed messages may still be waiting. */
  async idle(): Promise<void> {
    if (this.#running > 0) await new Promise<void>((resolve) => this.#idleWaiters.push(resolve))
  }

  /** Drops messages that are still waiting. */
  close(): void {
    this.#closed = true
    for (const cancel of this.#timers) cancel()
    this.#timers.clear()
    this.#waiting.clear()
  }

  #fn(id: string): AnyFn {
    const fn = this.#functions.get(id)
    if (fn?.kind !== "fn") throw new NotFoundError(`There is no function "${id}" that can be called`)
    return fn
  }

  #callFn(fn: AnyFn, payload: Omit<Envelope, "portask">, attempt: number, retries = false): Promise<Json> {
    return this.#track(
      fn,
      attempt,
      payload.input,
      async (call, host) => (call.output = await runFn(fn, { portask: 1, ...payload }, host)),
      retries,
    )
  }

  #deliver(functionId: string, payload: Omit<Envelope, "portask">, attempt = 1): void {
    const fn = this.#functions.get(functionId)
    const delay = ASYNC_DELAYS_MS[attempt - 1]
    const retries = delay !== undefined
    let result: Promise<unknown>
    if (fn?.kind === "fn") result = this.#callFn(fn, payload, attempt, retries)
    else if (fn?.kind === "subscriber") {
      const message = payload.input ?? null
      result = this.#track(fn, attempt, message, (_, host) => runSubscriber(fn, message, host), retries)
    } else return // Removed in the meantime.
    result.catch((error) => {
      if (retries && !isNonRetryable(error)) this.#later(delay, () => this.#deliver(functionId, payload, attempt + 1))
    })
  }

  #enqueue(queueId: string, item: Waiting): void {
    const waiting = this.#waiting.get(queueId) ?? []
    this.#waiting.set(queueId, waiting)
    waiting.push(item)
    this.#work(queueId)
  }

  /** Starts as many waiting messages as the queue's concurrency allows. */
  #work(queueId: string): void {
    const fn = this.#functions.get(queueId)
    const waiting = this.#waiting.get(queueId)
    if (fn?.kind !== "queue" || !waiting) return
    const { batchSize, concurrency = DEFAULT_BATCHES } = fn as AnyQueue
    while (waiting.length > 0 && (this.#active.get(queueId) ?? 0) < batchSize * concurrency) {
      this.#active.set(queueId, (this.#active.get(queueId) ?? 0) + 1)
      void this.#consume(fn, waiting.shift()!).finally(() => {
        this.#active.set(queueId, this.#active.get(queueId)! - 1)
        this.#work(queueId)
      })
    }
  }

  async #consume(fn: AnyQueue, { message, attempt }: Waiting): Promise<void> {
    await this.#track(fn, attempt, message, async (call, host) => {
      const outcome = await runQueue(fn, message, attempt, host, this.#options.random)
      if (outcome.status === "completed") return
      call.status = outcome.status === "retry" ? "retrying" : "failed"
      call.error = serializeError(outcome.error)
      if (outcome.status === "retry") {
        this.#later(outcome.delayMs, () => this.#enqueue(fn.id, { message, attempt: attempt + 1 }))
      }
    })
  }

  async #track<T>(
    fn: AnyFunction,
    attempt: number,
    input: Json | undefined,
    run: (call: FunctionCall, host: FunctionHost) => Promise<T>,
    retries = false,
  ): Promise<T> {
    const call: FunctionCall = {
      id: `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`,
      functionId: fn.id,
      kind: fn.kind,
      status: "running",
      attempt,
      startedAt: this.#clock.now(),
      ...(input !== undefined && { input }),
      logs: [],
    }
    this.#calls = [call, ...this.#calls].slice(0, KEPT_CALLS)
    this.#running++
    this.#options.onCall?.(call)
    try {
      const result = await run(call, {
        requestId: call.id,
        log: this.#logger(call),
        start: (request) => this.#options.start(request),
        publish: (request) => this.publish(request),
        send: (request) => this.send(request),
      })
      if (call.status === "running") call.status = "completed"
      return result
    } catch (error) {
      call.status = retries && !isNonRetryable(error) ? "retrying" : "failed"
      call.error = serializeError(error)
      throw error
    } finally {
      call.endedAt = this.#clock.now()
      this.#running--
      this.#options.onCall?.(call)
      if (this.#running === 0) for (const resolve of this.#idleWaiters.splice(0)) resolve()
    }
  }

  #logger(call: FunctionCall): Logger {
    const write = (level: LogLine["level"]) => (message: string, data?: Record<string, unknown>) => {
      const line = { level, message, at: this.#clock.now(), ...(data && { data: loggable(data) }) }
      call.logs.push(line)
      this.#options.onCallLog?.(call, line)
    }
    return { debug: write("debug"), info: write("info"), warn: write("warn"), error: write("error") }
  }

  #later(ms: number, run: () => void): void {
    if (this.#closed) return
    if (ms <= 0) {
      run()
      return
    }
    const cancel = this.#clock.at(this.#clock.now() + ms, () => {
      this.#timers.delete(cancel)
      run()
    })
    this.#timers.add(cancel)
  }
}

/** Logging must never fail the function, whatever it is given. */
function loggable(data: Record<string, unknown>): NonNullable<LogLine["data"]> {
  try {
    return encode(data) as NonNullable<LogLine["data"]>
  } catch {
    return { data: String(data) } as NonNullable<LogLine["data"]>
  }
}
