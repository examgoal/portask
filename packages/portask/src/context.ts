import type { Duration } from "./duration.ts"
import type { AnyEvent, EventPayload, EventToken } from "./event.ts"
import type { AnyQueue, AnyTopic, QueueMessage, SendOptions, TopicMessage } from "./functions/define.ts"
import type { RetryPolicy } from "./retry.ts"
import type { RequireSerializable } from "./serializable.ts"
import type { AnyTask, InputArgs, RunHandle, TaskInput, TaskOutput } from "./task.ts"

type Awaitable<T> = T | Promise<T>

export interface Logger {
  debug(message: string, data?: Record<string, unknown>): void
  info(message: string, data?: Record<string, unknown>): void
  warn(message: string, data?: Record<string, unknown>): void
  error(message: string, data?: Record<string, unknown>): void
}

/** What a step callback receives. */
export interface StepInfo {
  /** `1` on the first attempt. */
  readonly attempt: number
  /** Aborted when the step times out or the run stops. Pass it to `fetch` and friends. */
  readonly signal: AbortSignal
  /**
   * The same on every attempt of this step in this run, and different everywhere else.
   * Send it to APIs that accept an idempotency key, because a step can run more than once.
   */
  readonly idempotencyKey: string
  readonly log: Logger
}

export interface StepOptions {
  /** Overrides the task's `retry` field by field. `false` allows a single attempt. */
  retry?: RetryPolicy | false
  /** Fails the attempt after this long. */
  timeout?: Duration
}

export interface RunInfo {
  readonly id: string
  readonly taskId: string
  /** When the schedule was due. Only set on runs started by the task's schedule. */
  readonly scheduledAt?: Date
}

export interface WaitForEventOptions {
  /** Fails the wait with an `EventTimeoutError` after this long. */
  timeout: Duration
  /** Hands the token to whoever will complete the event. Retried like a step. */
  notify?: (token: EventToken) => Awaitable<unknown>
}

export interface FanOutOptions {
  /** How many branches may run at once. Default: all of them. */
  concurrency?: number
}

type Branch<T = unknown> = (ctx: TaskContext) => Promise<T>
type BranchResults<B extends readonly Branch[]> = { -readonly [K in keyof B]: Awaited<ReturnType<B[K]>> }

/**
 * The durable operations available to a task.
 *
 * A task is re-run from the top each time it resumes, and finished operations return their recorded
 * result instead of running again. So anything with a side effect, or that gives a different answer
 * each time, belongs inside `ctx.step`.
 */
export interface TaskContext {
  readonly run: RunInfo
  /** Logs once per run: lines already written are not repeated on replay. */
  readonly log: Logger

  /** Runs a function once and records its result. Retries it when it throws. */
  step<T>(name: string, fn: ((info: StepInfo) => Awaitable<T>) & RequireSerializable<T>): Promise<T>
  step<T>(
    name: string,
    options: StepOptions,
    fn: ((info: StepInfo) => Awaitable<T>) & RequireSerializable<T>,
  ): Promise<T>

  /** Pauses the run. No compute is used while it waits. */
  sleep(name: string, duration: Duration): Promise<void>
  /** Pauses the run until a point in time. Continues at once if it has passed. */
  sleepUntil(name: string, date: Date): Promise<void>

  /** Runs another task and waits for its output. Throws a `TaskCallError` if it fails. */
  call<T extends AnyTask>(task: T, ...input: InputArgs<TaskInput<T>>): Promise<TaskOutput<T>>
  /** Starts another task and continues without waiting for it. */
  start<T extends AnyTask>(task: T, ...input: InputArgs<TaskInput<T>>): Promise<RunHandle<T["id"], TaskOutput<T>>>

  /** Sends a message to every subscriber of a topic. Retried like a step, so it can arrive twice. */
  publish<T extends AnyTopic>(topic: T, message: TopicMessage<T>): Promise<void>
  /** Adds a message to a queue. Retried like a step, so it can arrive twice. */
  send<Q extends AnyQueue>(queue: Q, message: QueueMessage<Q>, options?: SendOptions): Promise<void>

  /** Pauses the run until the event is completed from outside, and returns its payload. */
  waitForEvent<E extends AnyEvent>(name: string, event: E, options: WaitForEventOptions): Promise<EventPayload<E>>

  /**
   * Runs branches at the same time and returns their results in order. Each branch must use the
   * `ctx` it is given. If one fails, the others are stopped and its error is thrown.
   */
  all<const B extends readonly Branch[]>(name: string, branches: B, options?: FanOutOptions): Promise<BranchResults<B>>
  /** Like {@link all}, with one branch per item. */
  map<Item, T>(
    name: string,
    items: readonly Item[],
    fn: ((item: Item, ctx: TaskContext, index: number) => Promise<T>) & RequireSerializable<T>,
    options?: FanOutOptions,
  ): Promise<T[]>

  /** The current time, the same on every replay. */
  now(): Promise<Date>
  /** A random UUID, the same on every replay. */
  uuid(): Promise<string>
}
