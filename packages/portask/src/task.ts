import type { Logger, RunInfo, TaskContext } from "./context.ts"
import { parseCron } from "./cron.ts"
import { type Duration, durationToMs } from "./duration.ts"
import { assertId } from "./event.ts"
import { type RetryPolicy, resolveRetry } from "./retry.ts"
import type { Schema, SchemaInput, SchemaOutput } from "./schema.ts"
import type { RequireSerializable } from "./serializable.ts"

export const TASK: unique symbol = Symbol.for("portask.task") as never

/**
 * Settings for one platform. Empty here: installing an adapter such as `@portask/aws` adds its own
 * key, so you only see options for platforms you use.
 */
// biome-ignore lint/suspicious/noEmptyInterface: adapters add to it by declaration merging.
export interface PlatformOptions {}

type Split<S extends string> = S extends `${infer Head} ${infer Rest}` ? [Head, ...Split<Rest>] : [S]

/** Checks a literal cron string for five fields. A plain `string` is checked when the task is defined. */
type CheckCron<C extends string> = string extends C
  ? C
  : Split<C>["length"] extends 5
    ? "" extends Split<C>[number]
      ? "Cron fields must be separated by single spaces"
      : C
    : "Cron needs five fields: minute hour day-of-month month day-of-week"

export interface ScheduleTick {
  readonly scheduledAt: Date
}

type ScheduleInput<I> = [I] extends [void]
  ? { input?: undefined }
  : { /** The input for scheduled runs, or a function that makes it. */ input: I | ((tick: ScheduleTick) => I) }

/** A cron schedule as it is written in a definition. */
export type ScheduleOptions<Cron extends string, Input> = {
  cron: CheckCron<Cron>
  timezone?: string
} & ScheduleInput<Input>

export interface Schedule {
  readonly cron: string
  readonly timezone: string
  readonly input?: unknown
}

/** What `onFailure` is given. */
export interface TaskFailure<Input = unknown> {
  readonly error: Error
  readonly run: RunInfo
  /** The validated input. `undefined` if the input is what was wrong. */
  readonly input: Input | undefined
  readonly log: Logger
}

export interface TaskOptions<Id extends string, S extends Schema | undefined, Output, Cron extends string> {
  /** Unique within your project. Changing it makes a new task. */
  id: Id
  /** Any Standard Schema (Zod, Valibot, ArkType). Leave it out for a task without input. */
  input?: S
  /** Default retry policy for the task's steps. */
  retry?: RetryPolicy | false
  /** Fails a run that takes longer than this, waits included. Default `"30d"`, at most `"366d"`. */
  maxDuration?: Duration
  /** Runs the task on a five-field cron schedule. `timezone` defaults to `"UTC"`. */
  schedule?: ScheduleOptions<Cron, SchemaInput<S>>
  /**
   * Called when a run has failed, for example to tell someone. It runs like a step, with the task's
   * retry policy, and the run still fails afterwards. Not called for runs that are cancelled, take
   * longer than `maxDuration` or are killed by the platform.
   */
  onFailure?: (failure: TaskFailure<SchemaOutput<S>>) => unknown
  /** Settings that only apply on one platform. */
  platform?: PlatformOptions
  run: ((input: SchemaOutput<S>, ctx: TaskContext) => Promise<Output>) & RequireSerializable<Output>
}

export interface Task<Id extends string = string, S extends Schema | undefined = Schema | undefined, Output = unknown> {
  readonly [TASK]: true
  readonly id: Id
  readonly input: S
  readonly retry: RetryPolicy | false | undefined
  readonly maxDurationMs: number
  readonly schedule: Schedule | undefined
  readonly onFailure: ((failure: TaskFailure<any>) => unknown) | undefined
  readonly platform: PlatformOptions
  readonly run: (input: SchemaOutput<S>, ctx: TaskContext) => Promise<Output>
}

export type AnyTask = Task<string, any, any>
/** What starting the task takes. */
export type TaskInput<T> = T extends Task<string, infer S, any> ? SchemaInput<S> : never
/** What the task returns. */
export type TaskOutput<T> = T extends Task<string, any, infer O> ? O : never

/** Makes the input argument optional when the task takes none. */
export type InputArgs<I> = 0 extends 1 & I
  ? [input: I]
  : [I] extends [void]
    ? [input?: undefined]
    : undefined extends I
      ? [input?: I]
      : [input: I]

/** Refers to a started run. Plain data, so you can store it or send it elsewhere. */
export interface RunHandle<Id extends string = string, Output = unknown> {
  readonly id: string
  readonly taskId: Id
  /** Carries the output type. Never set at run time. */
  readonly "~output"?: Output
}

const MAX_DURATION_MS = durationToMs("366d")

/**
 * Defines a task.
 *
 * @example
 * export const sendEmail = task({
 *   id: "send-email",
 *   input: z.object({ to: z.email() }),
 *   run: async ({ to }, ctx) => {
 *     return await ctx.step("send", () => mailer.send(to))
 *   },
 * })
 */
export function task<
  const Id extends string,
  Output,
  S extends Schema | undefined = undefined,
  const Cron extends string = string,
>(options: TaskOptions<Id, S, Output, Cron>): Task<Id, S, Output> {
  assertId("task", options.id)
  const where = `task "${options.id}"`
  resolveRetry(options.retry)
  const maxDurationMs = durationToMs(options.maxDuration ?? "30d")
  if (maxDurationMs < 1_000 || maxDurationMs > MAX_DURATION_MS) {
    throw new TypeError(`maxDuration of ${where} must be between "1s" and "366d"`)
  }
  return Object.freeze({
    [TASK]: true as const,
    id: options.id,
    input: options.input as S,
    retry: options.retry,
    maxDurationMs,
    schedule: options.schedule && resolveSchedule(options.schedule, where),
    onFailure: options.onFailure,
    platform: options.platform ?? {},
    run: options.run,
  })
}

export function resolveSchedule(
  { cron, timezone = "UTC", input }: { cron: string; timezone?: string; input?: unknown },
  where: string,
): Schedule {
  parseCron(cron)
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone })
  } catch {
    throw new TypeError(`schedule.timezone of ${where} is not a known time zone: "${timezone}"`)
  }
  return { cron: cron.trim(), timezone, input }
}

export const isTask = (value: unknown): value is AnyTask => typeof value === "object" && value !== null && TASK in value
