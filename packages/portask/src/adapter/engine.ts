import type { Json } from "../codec.ts"
import type { Logger } from "../context.ts"
import { SerializationError, type SerializedError } from "../errors.ts"
import type { ResolvedRetryPolicy } from "../retry.ts"
import type { AnyTask } from "../task.ts"

/**
 * What a platform must provide to run portask tasks.
 *
 * Core turns `ctx` calls into these operations and handles types, validation, encoding, naming and
 * errors. An engine only makes operations durable. Its contract:
 *
 * - **Replay.** After an interruption the task is run again from the top. An operation that already
 *   finished returns its recorded result, or throws its recorded failure, without running again.
 * - **Failures.** An operation that fails for good throws an {@link OperationError}.
 * - **Suspension.** To suspend, an engine leaves the operation's promise pending and ends the
 *   invocation. It must not throw, because the task could catch it.
 * - **One at a time.** Core never starts an operation on an engine while another one on the same
 *   engine is running. Only branches of a `fanOut` run concurrently, each on its own engine.
 *
 * Run `portask/conformance` against an engine to check that it behaves.
 */
export interface DurableEngine {
  /** Must stay silent while replaying. */
  readonly log: Logger
  step(op: StepOperation): Promise<Json>
  sleep(op: SleepOperation): Promise<void>
  call(op: CallOperation): Promise<Json>
  event(op: EventOperation): Promise<Json>
  fanOut(op: FanOutOperation): Promise<Json[]>
  /**
   * Called when the task function, or the branch this engine belongs to, returns. An engine that can
   * tell throws a `NonDeterminismError` if a replay left out operations that are on record.
   */
  finish?(): void
}

export interface Operation {
  /** Unique in the run and the same on every replay. Use it as the storage key. */
  readonly id: string
  /** For display. May repeat within a run. */
  readonly name: string
}

export interface StepAttempt {
  /** `1` on the first attempt. */
  readonly attempt: number
  /** Aborted when the platform stops the invocation. */
  readonly signal: AbortSignal
  readonly log: Logger
  /** Set if the platform can't let the attempt run for as long as it likes. */
  readonly timeLimit?: {
    readonly ms: number
    /** What the limit is and what to do about it. Follows the step's name in the error. */
    readonly reason: string
  }
}

export interface StepOperation extends Operation {
  /** Ask `nextRetryDelay` what to do after a failed attempt. */
  readonly retry: ResolvedRetryPolicy
  /** Runs one attempt. Already applies the step's timeout. */
  execute(attempt: StepAttempt): Promise<Json>
}

export interface SleepOperation extends Operation {
  /** A length of time from now, or a point in time. */
  readonly until: { readonly ms: number } | { readonly date: Date }
}

export interface CallOperation extends Operation {
  readonly taskId: string
  /** The task itself, for engines that run it in the same process. */
  readonly task: AnyTask
  readonly payload: Envelope
}

export interface EventOperation extends Operation {
  readonly eventId: string
  readonly timeoutMs: number
  readonly retry: ResolvedRetryPolicy
  /** Delivers the token. Run it like a step. */
  readonly notify: ((token: string) => Promise<void>) | undefined
}

export interface FanOutBranch extends Operation {
  run(engine: DurableEngine): Promise<Json>
}

export interface FanOutOperation extends Operation {
  readonly concurrency: number
  readonly branches: readonly FanOutBranch[]
}

/** The payload a run is started with. Holds nothing that changes between identical triggers. */
export interface Envelope {
  readonly portask: 1
  readonly input?: Json
  /** ISO time. Set only on scheduled runs, which take their input from the task's schedule. */
  readonly scheduledAt?: string
}

export interface StartRequest {
  readonly taskId: string
  readonly payload: Envelope
  readonly idempotencyKey?: string
}

export interface PublishRequest {
  readonly topicId: string
  readonly message: Json
}

export interface SendRequest {
  readonly queueId: string
  readonly message: Json
  readonly delaySeconds?: number
}

export interface CallRequest {
  readonly functionId: string
  readonly payload: Envelope
}

export type OperationFailure = "failed" | "timed-out"

/** Thrown by engines when an operation has failed for good. */
export class OperationError extends Error {
  override name = "OperationError"
  readonly error: SerializedError
  readonly reason: OperationFailure

  constructor(error: SerializedError, reason: OperationFailure = "failed") {
    super(error.message)
    this.error = error
    this.reason = reason
  }
}

/** Reads a run's payload. Plain JSON without an envelope, such as a console test event, is the input itself. */
export function readEnvelope(payload: unknown): Envelope {
  if (typeof payload === "object" && payload !== null) {
    const { portask: version } = payload as { portask?: unknown }
    if (version === 1) return payload as Envelope
    if (typeof version === "number") {
      throw new SerializationError(
        "This run was started by a newer version of portask than the one the task was deployed with. Deploy the task again.",
      )
    }
  }
  return payload === undefined || payload === null ? { portask: 1 } : { portask: 1, input: payload as Json }
}
