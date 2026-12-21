import { types } from "node:util"
import type { Json } from "./codec.ts"
import type { Duration } from "./duration.ts"

/** An error in storable form. */
export interface SerializedError {
  name: string
  message: string
  stack?: string
  cause?: SerializedError
  /** Details worth keeping: `code` and `status`, and what portask errors carry, such as validation issues. */
  data?: { [key: string]: Json }
}

// Marks looked up by symbol, not `instanceof`: a task bundle and the tool running it can each
// hold their own copy of portask.
const NON_RETRYABLE: unique symbol = Symbol.for("portask.non-retryable") as never
const RETRY_AFTER: unique symbol = Symbol.for("portask.retry-after") as never
const DETAILS: unique symbol = Symbol.for("portask.error-details") as never

/** Base class of every error portask raises. */
export class PortaskError extends Error {
  override name = "PortaskError"
  get [DETAILS](): SerializedError["data"] {
    return undefined
  }
}

export const isNonRetryable = (error: unknown): boolean =>
  typeof error === "object" && error !== null && NON_RETRYABLE in error

export const retryAfterOf = (error: unknown): Duration | undefined =>
  typeof error === "object" && error !== null && RETRY_AFTER in error ? (error[RETRY_AFTER] as Duration) : undefined

/** Throw inside a step to fail it at once, skipping any retries left. */
export class NonRetryableError extends PortaskError {
  override name = "NonRetryableError"
  get [NON_RETRYABLE](): true {
    return true
  }
}

/** Throw inside a step to choose when the next attempt runs, for example from a `Retry-After` header. */
export class RetryAfterError extends PortaskError {
  override name = "RetryAfterError"
  readonly retryAfter: Duration

  constructor(message: string, options: ErrorOptions & { retryAfter: Duration }) {
    super(message, options)
    this.retryAfter = options.retryAfter
  }

  get [RETRY_AFTER](): Duration {
    return this.retryAfter
  }

  override get [DETAILS]() {
    return { retryAfter: this.retryAfter }
  }
}

/** A value could not be stored, or was over the size limit. */
export class SerializationError extends NonRetryableError {
  override name = "SerializationError"
}

export interface ValidationIssue {
  message: string
  path: string
}

/** An input or event payload did not match its schema. */
export class ValidationError extends NonRetryableError {
  override name = "ValidationError"
  readonly issues: readonly ValidationIssue[]

  constructor(what: string, issues: readonly ValidationIssue[]) {
    super(`Invalid ${what}: ${issues.map(({ path, message }) => (path ? `${path}: ${message}` : message)).join("; ")}`)
    this.issues = issues
  }

  override get [DETAILS]() {
    return { issues: this.issues.slice(0, MAX_ISSUES).map(({ message, path }) => ({ message, path })) }
  }
}

/** The task used `ctx` in a way that can't be replayed. */
export class TaskUsageError extends NonRetryableError {
  override name = "TaskUsageError"
}

/** On replay the task took a different path from the one on record. */
export class NonDeterminismError extends NonRetryableError {
  override name = "NonDeterminismError"
}

/** A step took longer than its `timeout`. Counts as a failed attempt, so it is retried. */
export class StepTimeoutError extends PortaskError {
  override name = "StepTimeoutError"
}

/** A step failed and has no attempts left. `cause` is the last error it threw. */
export class StepFailedError extends PortaskError {
  override name = "StepFailedError"
  readonly step: string
  declare readonly cause: Error

  constructor(step: string, cause: Error) {
    super(`Step "${step}" failed: ${cause.message}`, { cause })
    this.step = step
  }

  override get [DETAILS]() {
    return { step: this.step }
  }
}

/** A task started with `ctx.call` did not complete. `cause` is why. */
export class TaskCallError extends PortaskError {
  override name = "TaskCallError"
  readonly taskId: string
  declare readonly cause: Error

  constructor(taskId: string, cause: Error) {
    super(`Task "${taskId}" failed: ${cause.message}`, { cause })
    this.taskId = taskId
  }

  override get [DETAILS]() {
    return { taskId: this.taskId }
  }
}

/** `ctx.waitForEvent` reached its timeout. */
export class EventTimeoutError extends PortaskError {
  override name = "EventTimeoutError"
  readonly eventId: string

  constructor(eventId: string) {
    super(`Timed out waiting for event "${eventId}"`)
    this.eventId = eventId
  }

  override get [DETAILS]() {
    return { eventId: this.eventId }
  }
}

/** The event was failed with `client.events.fail`, or its `notify` callback kept failing. */
export class EventFailedError extends PortaskError {
  override name = "EventFailedError"
  readonly eventId: string
  declare readonly cause: Error

  constructor(eventId: string, cause: Error) {
    super(`Event "${eventId}" failed: ${cause.message}`, { cause })
    this.eventId = eventId
  }

  override get [DETAILS]() {
    return { eventId: this.eventId }
  }
}

/** An idempotency key was reused with a different input. */
export class IdempotencyConflictError extends PortaskError {
  override name = "IdempotencyConflictError"
}

/** No task or run with that identifier exists, or no task is waiting for that event token any more. */
export class NotFoundError extends PortaskError {
  override name = "NotFoundError"
}

// Platforms store an error with everything it carries in about 1 MB, and a message can hold a whole
// response body. An error over the limit would fail the run without a retry or a chance to catch it.
const MAX_CAUSE_DEPTH = 5
const MAX_MESSAGE_LENGTH = 8_000
const MAX_STACK_LENGTH = 8_000
const MAX_ISSUES = 100

/** Turns anything thrown into storable form. */
export function serializeError(thrown: unknown, depth = 0): SerializedError {
  if (!isError(thrown)) {
    const message = typeof thrown === "string" ? thrown : `Non-error thrown: ${describe(thrown)}`
    return { name: "Error", message: shorten(message, MAX_MESSAGE_LENGTH) }
  }
  const { stack, cause } = thrown
  const message = shorten(messageOf(thrown), MAX_MESSAGE_LENGTH)
  const out: SerializedError = { name: String(thrown.name || "Error"), message }
  if (typeof stack === "string") {
    // A stack starts with the message, which must not push out the lines that follow.
    const frames = stack.search(/\n\s+at /)
    const lines = frames < 0 ? "" : shorten(stack.slice(frames), MAX_STACK_LENGTH)
    out.stack = shorten(frames < 0 ? stack : stack.slice(0, frames), MAX_MESSAGE_LENGTH) + lines
  }
  if (cause !== undefined && depth < MAX_CAUSE_DEPTH) out.cause = serializeError(cause, depth + 1)
  const data = { ...codesOf(thrown), ...(thrown as { [DETAILS]?: SerializedError["data"] })[DETAILS] }
  if (Object.keys(data).length > 0) out.data = data
  return out
}

/** Errors from another realm, such as a test runner's sandbox, are not `instanceof` this one's `Error`. */
const isError = (value: unknown): value is Error => value instanceof Error || types.isNativeError(value)

const shorten = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max)}… (${text.length - max} more characters)`

/** Some errors, such as a refused connection, have no message of their own. */
function messageOf(error: Error & { code?: unknown; errors?: unknown }): string {
  if (error.message) return String(error.message)
  const inner = Array.isArray(error.errors)
    ? error.errors.map((one) => (isError(one) ? one.message : describe(one)))
    : []
  return inner.join("; ") || (typeof error.code === "string" ? error.code : "")
}

/** What programs look at to tell errors apart. Other properties may hold secrets, such as request headers. */
function codesOf(error: Error): { [key: string]: Json } {
  const out: { [key: string]: Json } = {}
  for (const key of ["code", "status", "statusCode"] as const) {
    const value = (error as { code?: unknown; status?: unknown; statusCode?: unknown })[key]
    if (typeof value === "number" || (typeof value === "string" && value.length <= 200)) out[key] = value
  }
  return out
}

// Rebuilt errors get their class back, so `instanceof` gives the same answer on every replay.
const CLASSES: Record<string, { prototype: Error }> = {
  EventFailedError,
  EventTimeoutError,
  IdempotencyConflictError,
  NonDeterminismError,
  NonRetryableError,
  NotFoundError,
  PortaskError,
  RetryAfterError,
  SerializationError,
  StepFailedError,
  StepTimeoutError,
  TaskCallError,
  TaskUsageError,
  ValidationError,
}

/** Rebuilds an error from {@link serializeError}, keeping its class, message, stack and cause. */
export function deserializeError(error: SerializedError): Error {
  const out = new Error(error.message)
  const known = Object.hasOwn(CLASSES, error.name) ? CLASSES[error.name] : undefined
  if (known) Object.setPrototypeOf(out, known.prototype)
  // Own and non-enumerable, like the properties Error itself defines.
  const define = (key: string, value: unknown) =>
    Object.defineProperty(out, key, { value, configurable: true, writable: true })
  define("name", error.name)
  define("stack", error.stack ?? `${error.name}: ${error.message}`)
  if (error.cause) define("cause", deserializeError(error.cause))
  if (error.data) Object.assign(out, error.data)
  return out
}

function describe(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}
