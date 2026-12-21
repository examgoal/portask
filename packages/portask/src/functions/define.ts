import type { Logger } from "../context.ts"
import { type Duration, durationToMs } from "../duration.ts"
import { assertId } from "../event.ts"
import { type RetryPolicy, resolveRetry } from "../retry.ts"
import type { Schema, SchemaInput, SchemaOutput } from "../schema.ts"
import type { RequireSerializable } from "../serializable.ts"
import {
  type AnyTask,
  type InputArgs,
  type PlatformOptions,
  type RunHandle,
  resolveSchedule,
  type Schedule,
  type ScheduleOptions,
  type TaskInput,
  type TaskOutput,
} from "../task.ts"
import type { AnyHttp } from "./http.ts"

export const FUNCTION: unique symbol = Symbol.for("portask.function") as never
export const TOPIC: unique symbol = Symbol.for("portask.topic") as never

type Awaitable<T> = T | Promise<T>

export interface StartOptions {
  /** Starting the same task again with the same key returns the first run instead of starting another. */
  idempotencyKey?: string
}

export interface SendOptions {
  /** Holds the message back for this long, at most `"15m"`. */
  delay?: Duration
}

/** What a function can use besides its input. */
export interface FunctionContext {
  readonly functionId: string
  /** Identifies this request, message or call in the logs. */
  readonly requestId: string
  readonly log: Logger
  /** Starts a durable task and returns without waiting for it. */
  start<T extends AnyTask>(
    task: T,
    ...args: [...InputArgs<TaskInput<T>>, options?: StartOptions]
  ): Promise<RunHandle<T["id"], TaskOutput<T>>>
  /** Sends a message to every subscriber of a topic. */
  publish<T extends AnyTopic>(topic: T, message: TopicMessage<T>): Promise<void>
  /** Adds a message to a queue. */
  send<Q extends AnyQueue>(queue: Q, message: QueueMessage<Q>, options?: SendOptions): Promise<void>
}

export interface QueueContext extends FunctionContext {
  /** `1` the first time the message is delivered. */
  readonly attempt: number
}

export interface FnContext extends FunctionContext {
  /** When the schedule was due. Only set when the schedule started this call. */
  readonly scheduledAt?: Date
}

interface Definition<Kind extends string, Id extends string> {
  readonly [FUNCTION]: true
  readonly kind: Kind
  readonly id: Id
  readonly platform: PlatformOptions
}

/** Something published once and delivered to every subscriber. */
export interface Topic<Id extends string = string, S extends Schema = Schema> {
  readonly [TOPIC]: true
  readonly id: Id
  readonly schema: S
}
export type AnyTopic = Topic<string, any>
/** What publishing to the topic takes. */
export type TopicMessage<T> = T extends Topic<string, infer S> ? SchemaInput<S> : never

/**
 * Defines a topic. Export it next to your functions.
 *
 * @example
 * export const orderPaid = topic({ id: "order-paid", schema: z.object({ orderId: z.string() }) })
 */
export function topic<const Id extends string, S extends Schema>(options: { id: Id; schema: S }): Topic<Id, S> {
  assertId("topic", options.id)
  return Object.freeze({ [TOPIC]: true as const, id: options.id, schema: options.schema })
}

export interface Subscriber<Id extends string = string, T extends AnyTopic = AnyTopic>
  extends Definition<"subscriber", Id> {
  readonly topic: T
  readonly run: (message: any, ctx: FunctionContext) => unknown
}
export type AnySubscriber = Subscriber<string, any>

/**
 * Runs a function for every message that is published to a topic. A message can arrive more than
 * once. When the function throws, the platform tries it again: on AWS twice, after one and then two
 * minutes. Send the message on to a {@link queue} when you need other retries.
 *
 * @example
 * export const sendReceipt = subscribe({
 *   id: "send-receipt",
 *   topic: orderPaid,
 *   run: async ({ orderId }) => mailer.sendReceipt(orderId),
 * })
 */
export function subscribe<const Id extends string, S extends Schema>(options: {
  /** Unique among your project's functions and tasks. */
  id: Id
  topic: Topic<string, S>
  platform?: PlatformOptions
  run: (message: SchemaOutput<S>, ctx: FunctionContext) => unknown
}): Subscriber<Id, Topic<string, S>> {
  assertId("function", options.id)
  return define("subscriber", options, { topic: options.topic, run: options.run })
}

export interface Queue<Id extends string = string, S extends Schema = Schema> extends Definition<"queue", Id> {
  readonly schema: S
  readonly retry: RetryPolicy | false
  readonly batchSize: number
  readonly concurrency: number | undefined
  readonly run: (message: any, ctx: QueueContext) => unknown
}
export type AnyQueue = Queue<string, any>
/** What sending to the queue takes. */
export type QueueMessage<Q> = Q extends Queue<string, infer S> ? SchemaInput<S> : never

const QUEUE_RETRY: RetryPolicy = { maxAttempts: 5 }

/**
 * Defines a queue and the function that works through it. A message that keeps failing ends up in
 * the queue's dead letter queue. Messages can arrive more than once and in any order.
 *
 * @example
 * export const resizeImage = queue({
 *   id: "resize-image",
 *   schema: z.object({ key: z.string() }),
 *   concurrency: 5,
 *   run: async ({ key }) => images.resize(key),
 * })
 */
export function queue<const Id extends string, S extends Schema>(options: {
  /** Unique among your project's functions and tasks. */
  id: Id
  schema: S
  /** When to try a failed message again. Default: 5 attempts, starting 1 second apart. */
  retry?: RetryPolicy | false
  /** How many messages one invocation gets at most. They run at the same time, and fail one by one. Default `10`. */
  batchSize?: number
  /** How many batches run at once, 2 to 1,000. Default: as many as the platform allows. */
  concurrency?: number
  platform?: PlatformOptions
  run: (message: SchemaOutput<S>, ctx: QueueContext) => unknown
}): Queue<Id, S> {
  assertId("function", options.id)
  const { id, schema, batchSize = 10, concurrency, run } = options
  const retry = options.retry === false ? false : { ...QUEUE_RETRY, ...options.retry }
  resolveRetry(retry)
  const check = (name: string, value: number, min: number, max: number) => {
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new TypeError(`${name} of queue "${id}" must be a whole number from ${min} to ${max}, got ${value}`)
    }
  }
  check("batchSize", batchSize, 1, 10)
  if (concurrency !== undefined) check("concurrency", concurrency, 2, 1_000)
  return define("queue", options, { schema, retry, batchSize, concurrency, run })
}

/** Events of one platform that start a {@link fn}. Adapters make these, such as `s3` in `@portask/aws/events`. */
export interface Trigger<Event = unknown> {
  readonly platform: string
  readonly type: string
  /** Turns what the platform sends into events. Each one is a call of its own. */
  readonly read: (payload: any) => Event[]
}

export interface Fn<Id extends string = string, S extends Schema | undefined = Schema | undefined, Output = unknown>
  extends Definition<"fn", Id> {
  readonly input: S
  readonly schedule: Schedule | undefined
  readonly on: Trigger<any> | undefined
  readonly run: (input: any, ctx: FnContext) => Awaitable<Output>
}
export type AnyFn = Fn<string, any, any>
/** What calling the function takes. */
export type FnInput<F> = F extends Fn<string, infer S, any> ? SchemaInput<S> : never
/** What the function returns. */
export type FnOutput<F> = F extends Fn<string, any, infer O> ? O : never

export interface FnOptions<Id extends string, S extends Schema | undefined, Output, Cron extends string> {
  /** Unique among your project's functions and tasks. */
  id: Id
  /** Any Standard Schema (Zod, Valibot, ArkType). Leave it out for a function without input. */
  input?: S
  /** Calls the function on a five-field cron schedule. `timezone` defaults to `"UTC"`. */
  schedule?: ScheduleOptions<Cron, SchemaInput<S>>
  platform?: PlatformOptions
  run: ((input: SchemaOutput<S>, ctx: FnContext) => Awaitable<Output>) & RequireSerializable<Output>
}

export interface EventFnOptions<Id extends string, Event> {
  /** Unique among your project's functions and tasks. */
  id: Id
  /** What starts the function, such as `s3({ bucket })` from `@portask/aws/events`. */
  on: Trigger<Event>
  platform?: PlatformOptions
  run: (event: Event, ctx: FnContext) => unknown
}

/**
 * Defines a plain function: called from your app, on a schedule, or by events of a platform.
 * It runs once from start to end. For work that waits or has several steps, use a `task`.
 *
 * @example
 * export const convert = fn({
 *   id: "convert",
 *   input: z.object({ html: z.string() }),
 *   run: async ({ html }) => ({ text: toText(html) }),
 * })
 */
export function fn<const Id extends string, Event>(options: EventFnOptions<Id, Event>): Fn<Id, Schema<Event>, void>
export function fn<
  const Id extends string,
  Output,
  S extends Schema | undefined = undefined,
  const Cron extends string = string,
>(options: FnOptions<Id, S, Output, Cron>): Fn<Id, S, Output>
export function fn(options: FnOptions<string, any, any, any> & { on?: Trigger }): AnyFn {
  assertId("function", options.id)
  const { id, input, schedule, on, run } = options
  if (on && (input || schedule)) {
    throw new TypeError(`Function "${id}" has "on", so it can't also have an input schema or a schedule`)
  }
  return define("fn", options, {
    input,
    schedule: schedule && resolveSchedule(schedule, `function "${id}"`),
    on,
    run,
  })
}

/** Anything that is deployed as a plain function: not durable, and finished within minutes. */
export type AnyFunction = AnyHttp | AnySubscriber | AnyQueue | AnyFn

export function define<Kind extends string, Id extends string, Rest extends object>(
  kind: Kind,
  { id, platform = {} }: { id: Id; platform?: PlatformOptions },
  rest: Rest,
): Definition<Kind, Id> & Rest {
  return Object.freeze({ [FUNCTION]: true as const, kind, id, platform, ...rest })
}

export const isFunction = (value: unknown): value is AnyFunction =>
  typeof value === "object" && value !== null && FUNCTION in value

export const isTopic = (value: unknown): value is AnyTopic =>
  typeof value === "object" && value !== null && TOPIC in value

const MAX_DELAY_MS = durationToMs("15m")

/** Whole seconds, because that is what queues count in. */
export function delaySeconds({ delay }: SendOptions): number | undefined {
  if (delay === undefined) return undefined
  const ms = durationToMs(delay)
  if (ms > MAX_DELAY_MS) throw new TypeError(`A message can be delayed by at most "15m", got "${delay}"`)
  return Math.ceil(ms / 1_000)
}
