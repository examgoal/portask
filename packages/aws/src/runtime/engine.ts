import type { DurableContext, DurableLogger, Duration, RetryDecision } from "@aws/durable-execution-sdk-js"
import type { Logger } from "portask"
import {
  type CallOperation,
  type DurableEngine,
  type EventOperation,
  type FanOutOperation,
  type Json,
  nextRetryDelay,
  type ResolvedRetryPolicy,
  type SleepOperation,
  type StepAttempt,
  type StepOperation,
} from "portask/adapter"
import { RecordedError, toOperationError } from "./errors.ts"

/** Maps portask operations onto Lambda durable functions. */
export class LambdaEngine implements DurableEngine {
  readonly log: Logger
  readonly #context: DurableContext
  readonly #functionFor: (taskId: string) => string
  /** How long the function may run, which is what was left when it started. */
  readonly #timeoutMs: number

  constructor(
    context: DurableContext,
    functionFor: (taskId: string) => string,
    timeoutMs = context.lambdaContext.getRemainingTimeInMillis(),
  ) {
    this.#context = context
    this.#functionFor = functionFor
    this.#timeoutMs = timeoutMs
    // The SDK's logger is already silent during replay.
    this.log = toLogger(context.logger)
  }

  step(op: StepOperation): Promise<Json> {
    return recorded(() =>
      this.#context.step(
        op.name,
        ({ attempt, signal, logger }) =>
          recording(() =>
            op.execute({ attempt, signal, log: toLogger(logger as DurableLogger), ...this.#timeLimit() }),
          ),
        { retryStrategy: retryStrategy(op.retry) },
      ),
    )
  }

  /**
   * When a function runs out of time, Lambda starts it again and the step begins from the top, without
   * counting an attempt. That helps a step that started late, but one that had most of the time would
   * go around forever. So that one fails just before the end instead.
   */
  #timeLimit(): Pick<StepAttempt, "timeLimit"> {
    const left = this.#context.lambdaContext.getRemainingTimeInMillis()
    if (left < this.#timeoutMs / 2) return {}
    const reason =
      "was still running when the time limit of its Lambda function was about to end. " +
      "Raise platform.aws.timeout of the task, or split the step."
    // Failing takes time too: making the first stack trace, recording the error, and what the task does next.
    return { timeLimit: { ms: left - Math.min(3_000, left / 4), reason } }
  }

  async sleep({ name, until }: SleepOperation): Promise<void> {
    const ms = "ms" in until ? until.ms : until.date.getTime() - Date.now()
    await recorded(() => this.#context.wait(name, seconds(ms)))
  }

  call({ name, taskId, payload }: CallOperation): Promise<Json> {
    return recorded(() => this.#context.invoke<unknown, Json>(name, this.#functionFor(taskId), payload))
  }

  async event({ name, timeoutMs, notify, retry }: EventOperation): Promise<Json> {
    const timeout = seconds(timeoutMs)
    const result = await recorded(async () => {
      if (notify) {
        return this.#context.waitForCallback(name, (token) => recording(() => notify(token)), {
          timeout,
          retryStrategy: retryStrategy(retry),
        })
      }
      const [callback] = await this.#context.createCallback(name, { timeout })
      return callback
    })
    return JSON.parse(result) as Json
  }

  async fanOut({ name, concurrency, branches }: FanOutOperation): Promise<Json[]> {
    const result = await recorded(() =>
      this.#context.parallel<Json>(
        name,
        branches.map((branch) => ({
          name: branch.name,
          func: (context: DurableContext) =>
            recording(() => branch.run(new LambdaEngine(context, this.#functionFor, this.#timeoutMs))),
        })),
        Number.isFinite(concurrency) ? { maxConcurrency: concurrency } : {},
      ),
    )
    const [failure] = result.getErrors()
    if (failure) throw toOperationError(failure)
    return [...result.succeeded()].sort((a, b) => a.index - b.index).map((item) => item.result)
  }
}

/** Runs task code for the SDK, keeping the details of anything it throws. */
async function recording<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    throw new RecordedError(error)
  }
}

/** Runs an SDK operation, translating its failure for core. */
async function recorded<T>(run: () => PromiseLike<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    throw toOperationError(error)
  }
}

const retryStrategy =
  (policy: ResolvedRetryPolicy) =>
  (error: Error, attempt: number): RetryDecision => {
    const delay = nextRetryDelay(policy, error instanceof RecordedError ? error.original : error, attempt)
    return delay === null ? { shouldRetry: false } : { shouldRetry: true, delay: seconds(delay) }
  }

/** Lambda counts whole seconds and waits at least one. */
const seconds = (ms: number): Duration => ({ seconds: Math.max(1, Math.ceil(ms / 1_000)) })

function toLogger(logger: Pick<DurableLogger, "debug" | "info" | "warn" | "error">): Logger {
  const at = (level: keyof Logger) => (message: string, data?: Record<string, unknown>) =>
    data ? logger[level](message, data) : logger[level](message)
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") }
}
