import { PARSE } from "../adapter/run-task.ts"
import { type Client, createClient, type FinishedRun, type TriggerOptions } from "../client.ts"
import { decode, encode, type Json } from "../codec.ts"
import { isNonRetryable } from "../errors.ts"
import type { AnyEvent, EventInput } from "../event.ts"
import type {
  AnyFn,
  AnyQueue,
  AnySubscriber,
  FnInput,
  FnOutput,
  QueueMessage,
  Subscriber,
  TopicMessage,
} from "../functions/define.ts"
import { type FunctionHost, runFn, runHttp, runQueue, runSubscriber } from "../functions/handle.ts"
import {
  type AnyHttp,
  type Http,
  type HttpMethod,
  matchRoute,
  parseRoute,
  type RawQuery,
  type RouteParams,
} from "../functions/http.ts"
import { VirtualClock } from "../local/clock.ts"
import { LocalRuntime } from "../local/runtime.ts"
import { type LogLine, MemoryStore, type OperationType } from "../local/store.ts"
import { parse, type Schema, type SchemaInput } from "../schema.ts"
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

/** What to send to an `http` function. */
export type TestRequest<F> =
  F extends Http<string, infer R, infer Q, infer B>
    ? (Record<never, never> extends RouteParams<R>
        ? { params?: Record<never, never> }
        : { /** The variable parts of the route's path. */ params: RouteParams<R> }) &
        (B extends Schema ? { body: SchemaInput<B> } : { /** Text, or a value to send as JSON. */ body?: unknown }) & {
          query?: Q extends Schema ? SchemaInput<Q> : RawQuery
          headers?: Record<string, string>
          /** For a route with `ANY`. Default `"GET"`, or `"POST"` with a body. */
          method?: Exclude<HttpMethod, "ANY">
          /** For the route `"*"`. */
          path?: string
        }
    : never

type RequestArgs<F> =
  Record<never, never> extends TestRequest<F> ? [request?: TestRequest<F>] : [request: TestRequest<F>]
type MessageOf<F> = F extends Subscriber<string, infer T> ? TopicMessage<T> : QueueMessage<F>

/** What happened to a message. */
export type Delivery =
  | { readonly status: "completed" }
  /** It failed and is delivered again. `retryInMs` is only known for queues. */
  | { readonly status: "retrying"; readonly error: Error; readonly retryInMs?: number }
  /** It failed for good. A queue keeps it in its dead letter queue. */
  | { readonly status: "failed"; readonly error: Error }

/** What code under test sent out. Nothing of it is delivered. */
export interface Outbox {
  /** Tasks that functions started. Tasks that a task starts do run. */
  readonly started: { readonly task: string; readonly input: any; readonly idempotencyKey?: string }[]
  readonly published: { readonly topic: string; readonly message: any }[]
  readonly sent: { readonly queue: string; readonly message: any; readonly delaySeconds?: number }[]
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

  /** Sends a request to an `http` function. Pass a `Request` to control all of it. */
  request<F extends AnyHttp>(fn: F, ...args: RequestArgs<F>): Promise<Response>
  request(fn: AnyHttp, request: Request): Promise<Response>
  /** Delivers one message to a subscriber or queue, once. `attempt` defaults to `1`. */
  deliver<F extends AnySubscriber | AnyQueue>(
    fn: F,
    message: MessageOf<F>,
    options?: { attempt?: number },
  ): Promise<Delivery>
  /** Calls a plain function. Throws what it throws. */
  call<F extends AnyFn>(fn: F, ...input: InputArgs<FnInput<F>>): Promise<FnOutput<F>>
  /** What tasks and functions have sent out so far. */
  readonly outbox: Outbox
}

const SUBSCRIBER_ATTEMPTS = 3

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
  const outbox: Outbox = { started: [], published: [], sent: [] }
  const messages: Pick<FunctionHost, "publish" | "send"> = {
    publish: async ({ topicId, message }) => void outbox.published.push({ topic: topicId, message: decode(message) }),
    send: async ({ queueId, message, delaySeconds }) =>
      void outbox.sent.push({
        queue: queueId,
        message: decode(message),
        ...(delaySeconds !== undefined && { delaySeconds }),
      }),
  }
  const silent = () => {}
  const host: FunctionHost = {
    ...messages,
    requestId: "test",
    log: { debug: silent, info: silent, warn: silent, error: silent },
    start: async ({ taskId, payload, idempotencyKey }) => {
      const input = payload.input === undefined ? undefined : decode(payload.input)
      const count = outbox.started.push({ task: taskId, input, ...(idempotencyKey && { idempotencyKey }) })
      return { runId: `run_test_${count}` }
    },
  }

  const runner: TestRunner = {
    outbox,
    async request(fn: AnyHttp, given: Request | TestRequest<AnyHttp> = {}) {
      const request = given instanceof Request ? given : toRequest(fn, given)
      const match = matchRoute([fn], request.method, new URL(request.url).pathname)
      if (!match) throw new TypeError(`${request.method} ${request.url} doesn't match the route "${fn.route}"`)
      return runHttp(fn, request, match.params, host)
    },
    async deliver(fn: AnySubscriber | AnyQueue, message: unknown, { attempt = 1 } = {}) {
      const what = `message for ${fn.kind === "queue" ? `queue "${fn.id}"` : `topic "${fn.topic.id}"`}`
      const json = JSON.parse(JSON.stringify(encode(message, what))) as Json
      if (fn.kind === "queue") {
        const outcome = await runQueue(fn, json, attempt, host, () => 0.5)
        if (outcome.status === "completed") return outcome
        const error = outcome.error as Error
        return outcome.status === "dead"
          ? { status: "failed" as const, error }
          : { status: "retrying" as const, error, retryInMs: outcome.delayMs }
      }
      try {
        await runSubscriber(fn, json, host)
        return { status: "completed" as const }
      } catch (error) {
        return {
          status: attempt < SUBSCRIBER_ATTEMPTS && !isNonRetryable(error) ? ("retrying" as const) : ("failed" as const),
          error: error as Error,
        }
      }
    },
    async call(fn: AnyFn, input?: unknown): Promise<any> {
      const what = `input for function "${fn.id}"`
      if (fn.input) await parse(fn.input, input, what)
      const payload =
        input === undefined ? { portask: 1 as const } : { portask: 1 as const, input: encode(input, what) }
      return decode(await runFn(fn, payload, host))
    },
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
        outbox: messages,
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

function toRequest(fn: AnyHttp, options: TestRequest<AnyHttp>): Request {
  const {
    params = {},
    query = {},
    body,
    headers = {},
    path = "/",
  } = options as {
    params?: Record<string, string>
    query?: Record<string, unknown>
    body?: unknown
    headers?: Record<string, string>
    path?: string
  }
  const route = parseRoute(fn.route, fn.id)
  const filled = route.path?.replace(/\{(\w+)(\+?)\}/g, (_, name: string, greedy: string) => {
    const value = params[name]
    if (value === undefined) throw new TypeError(`The route "${fn.route}" needs params.${name}`)
    return greedy ? value.split("/").map(encodeURIComponent).join("/") : encodeURIComponent(value)
  })
  const url = new URL(filled ?? path, "http://localhost")
  for (const [name, value] of Object.entries(query ?? {})) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined) url.searchParams.append(name, item instanceof Date ? item.toISOString() : String(item))
    }
  }
  const fallback = body === undefined ? "GET" : "POST"
  const method = options.method ?? (route.method === "ANY" ? fallback : route.method)
  const json = body !== undefined && typeof body !== "string"
  return new Request(url, {
    method,
    headers: { ...(json && { "content-type": "application/json" }), ...headers },
    ...(body !== undefined && { body: json ? JSON.stringify(body) : (body as string) }),
  })
}
