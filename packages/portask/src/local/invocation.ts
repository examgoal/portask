import {
  type CallOperation,
  type DurableEngine,
  type EventOperation,
  type FanOutOperation,
  type Operation,
  OperationError,
  type SleepOperation,
  type StepOperation,
} from "../adapter/engine.ts"
import type { Json } from "../codec.ts"
import type { Logger } from "../context.ts"
import { NonDeterminismError, type SerializedError, serializeError } from "../errors.ts"
import { nextRetryDelay, type ResolvedRetryPolicy } from "../retry.ts"
import type { LogLine, OperationRecord, OperationType } from "./store.ts"

/** What an invocation needs from the runtime. */
export interface InvocationHost {
  now(): number
  random(): number
  save(record: OperationRecord): void
  /** Starts the run behind a `ctx.call`. Its result arrives by updating the record. */
  startChild(record: OperationRecord, op: CallOperation): void
  log(line: Omit<LogLine, "runId" | "at">): void
  /** Replaces a step's function, for tests. */
  mockStep?(name: string): (() => Promise<Json>) | undefined
}

const never = <T>(): Promise<T> => new Promise<T>(() => {})

/**
 * One pass through a task function, from the top until it finishes or has nothing left to do but
 * wait. Then it is suspended, and the next pass replays the recorded operations.
 */
export class Invocation {
  readonly root: Scope
  /** Resolves when every branch is waiting (`undefined`), or with an error the task may not catch. */
  readonly ended: Promise<Error | undefined>
  readonly #end: (error?: Error) => void
  readonly #blocked = new Map<Scope, () => void>()
  #active = 0
  #over = false

  constructor(
    readonly runId: string,
    readonly records: Map<string, OperationRecord>,
    readonly host: InvocationHost,
  ) {
    const { promise, resolve } = Promise.withResolvers<Error | undefined>()
    this.ended = promise
    this.#end = (error) => {
      this.#over = true
      resolve(error)
    }
    this.root = new Scope(this, "")
    this.root.setActive(true)
  }

  /** Checks again whether blocked operations can continue. */
  wake(): void {
    if (this.#over) return
    for (const check of [...this.#blocked.values()]) check()
  }

  /** Waits until `ready` returns true, letting the invocation suspend if nothing else is active. */
  block(scope: Scope, ready: () => boolean): Promise<void> {
    if (ready()) return Promise.resolve()
    return new Promise((resolve) => {
      this.#blocked.set(scope, () => {
        if (!ready()) return
        this.#blocked.delete(scope)
        scope.setActive(true)
        resolve()
      })
      scope.setActive(false)
      this.suspendIfIdle()
    })
  }

  count(change: 1 | -1): void {
    this.#active += change
  }

  unblock(scope: Scope): void {
    this.#blocked.delete(scope)
  }

  suspendIfIdle(): void {
    if (this.#active === 0) this.#end()
  }

  fail(error: Error): void {
    this.#end(error)
  }
}

/** The top level of a run, or one branch of a fan-out. Operations within a scope run one at a time. */
export class Scope implements DurableEngine {
  readonly #invocation: Invocation
  readonly #parentId: string
  readonly #recorded: string[] = []
  readonly #children = new Set<Scope>()
  readonly #abort = new AbortController()
  readonly log: Logger
  #position = 0
  #active = false
  #stopped = false

  constructor(invocation: Invocation, parentId: string) {
    this.#invocation = invocation
    this.#parentId = parentId
    for (const record of invocation.records.values()) {
      if (record.parentId === parentId) this.#recorded[record.index] = record.id
    }
    const replaying = () => this.#stopped || this.#position < this.#recorded.length
    this.log = createLogger((line) => {
      if (!replaying()) invocation.host.log(line)
    })
  }

  setActive(active: boolean): void {
    if (this.#active === active || (active && this.#stopped)) return
    this.#active = active
    this.#invocation.count(active ? 1 : -1)
  }

  /** Cuts off everything in this scope. Code still running in it waits forever at its next operation. */
  stop(reason?: Error): void {
    if (this.#stopped) return
    this.#stopped = true
    this.setActive(false)
    this.#invocation.unblock(this)
    this.#abort.abort(reason)
    for (const child of this.#children) child.stop(reason)
  }

  step(op: StepOperation): Promise<Json> {
    const { host } = this.#invocation
    const execute = host.mockStep?.(op.name) ?? op.execute
    return this.#operation("step", op, (record) =>
      this.#attempt(record, op.retry, () =>
        execute({
          attempt: record.attempt,
          signal: this.#abort.signal,
          log: createLogger((line) => host.log({ ...line, operationId: op.id })),
        }),
      ),
    )
  }

  async sleep(op: SleepOperation): Promise<void> {
    await this.#operation("sleep", op, async (record) => {
      record.wakeAt ??= "ms" in op.until ? this.#now() + op.until.ms : op.until.date.getTime()
      await this.#wait(record, () => this.#now() >= record.wakeAt!)
      return null
    })
  }

  call(op: CallOperation): Promise<Json> {
    return this.#operation("call", op, async (record) => {
      if (!record.childRunId) this.#invocation.host.startChild(record, op)
      await this.#wait(record, () => record.arrived !== undefined)
      return arrivedResult(record)
    })
  }

  event(op: EventOperation): Promise<Json> {
    return this.#operation("event", op, async (record) => {
      if (!record.token) {
        record.token = `evt_${crypto.randomUUID()}`
        record.eventId = op.eventId
        record.timeoutAt = this.#now() + op.timeoutMs
        this.#invocation.host.save(record)
      }
      const { notify } = op
      if (notify && !record.notified) {
        // An answer proves that the token arrived, even if `notify` then failed.
        await this.#attempt(record, op.retry, async () => {
          if (!record.arrived) await notify(record.token!).catch((error) => record.arrived ?? Promise.reject(error))
        })
      }
      record.notified = true
      record.wakeAt = record.timeoutAt!
      await this.#wait(record, () => record.arrived !== undefined || this.#now() >= record.timeoutAt!)
      if (record.arrived) return arrivedResult(record)
      throw new OperationError({ name: "EventTimeoutError", message: "Timed out" }, "timed-out")
    })
  }

  fanOut(op: FanOutOperation): Promise<Json[]> {
    return this.#operation("fan-out", op, async (parent) => {
      const results: Json[] = new Array(op.branches.length)
      const { promise, resolve, reject } = Promise.withResolvers<void>()
      const scopes = new Set<Scope>()
      let next = 0
      let unfinished = op.branches.length
      let failed = false

      const launch = () => {
        const index = next++
        const branch = op.branches[index]!
        const scope = new Scope(this.#invocation, branch.id)
        scopes.add(scope)
        this.#children.add(scope)
        scope.setActive(true)
        const record = this.#record("branch", branch, parent.id, index)
        const run = async () => {
          if (record.endedAt !== undefined) return settledResult(record)
          try {
            const result = await branch.run(scope)
            if (scope.#stopped) return never<Json>()
            this.#settle(record, { result })
            return result
          } catch (error) {
            if (scope.#stopped) return never<Json>()
            this.#settle(record, { error: serializeError(error) })
            return settledResult(record)
          }
        }
        run().then(
          (result) => {
            if (failed) return
            results[index] = result
            unfinished--
            if (next < op.branches.length) launch()
            else if (unfinished === 0) {
              this.setActive(true)
              resolve()
            }
            scope.stop()
            this.#invocation.suspendIfIdle()
          },
          (error) => {
            failed = true
            this.setActive(true)
            reject(error)
            for (const other of scopes) other.stop()
          },
        )
      }

      while (next < Math.min(op.concurrency, op.branches.length)) launch()
      this.setActive(false)
      this.#invocation.suspendIfIdle()
      await promise
      return results
    }) as Promise<Json[]>
  }

  finish(): void {
    const left = this.#stopped ? undefined : this.#recorded[this.#position]
    if (left === undefined) return
    const error = tookAnotherPath(this.#invocation.records.get(left), "returns")
    this.#invocation.fail(error)
    throw error
  }

  #now(): number {
    return this.#invocation.host.now()
  }

  /** Replays a recorded operation, or runs `body` and records how it ended. */
  async #operation(
    type: OperationType,
    op: Operation,
    body: (record: OperationRecord) => Promise<Json>,
  ): Promise<Json> {
    if (this.#stopped) return never()
    const index = this.#position++
    const expected = this.#recorded[index]
    const known = this.#invocation.records.get(op.id)
    if ((expected ?? op.id) !== op.id || (known && (known.index !== index || known.type !== type))) {
      const before = expected && this.#invocation.records.get(expected)
      this.#invocation.fail(tookAnotherPath(before || undefined, `runs ${type} "${op.name}"`))
      return never()
    }
    const record = this.#record(type, op, this.#parentId, index)
    if (record.endedAt !== undefined) return settledResult(record)
    try {
      const result = await body(record)
      if (this.#stopped) return never()
      this.#settle(record, { result })
      return result
    } catch (error) {
      if (this.#stopped) return never()
      if (!(error instanceof OperationError)) throw error
      this.#settle(record, { error: error.error, timedOut: error.reason === "timed-out" })
      throw error
    }
  }

  #record(type: OperationType, op: Operation, parentId: string, index: number): OperationRecord {
    const { records, runId, host } = this.#invocation
    let record = records.get(op.id)
    if (!record) {
      record = {
        runId,
        id: op.id,
        name: op.name,
        type,
        parentId,
        index,
        status: "running",
        attempt: 1,
        startedAt: host.now(),
      }
      records.set(op.id, record)
      host.save(record)
    }
    return record
  }

  #settle(record: OperationRecord, outcome: { result?: Json; error?: SerializedError; timedOut?: boolean }): void {
    delete record.wakeAt
    delete record.arrived
    if (outcome.error) {
      record.status = "failed"
      record.error = outcome.error
      if (outcome.timedOut) record.timedOut = true
    } else {
      record.status = "completed"
      record.result = outcome.result!
      delete record.error
    }
    record.endedAt = this.#now()
    this.#invocation.host.save(record)
    if (record.type === "fan-out" && outcome.error) this.#abandon(record)
  }

  /** Ends what the other branches of a failed fan-out were waiting for, because nothing will read it. */
  #abandon(fanOut: OperationRecord): void {
    for (const record of this.#invocation.records.values()) {
      if (record.endedAt !== undefined || !record.id.startsWith(`${fanOut.id}/`)) continue
      this.#settle(record, { error: { name: "PortaskError", message: "Stopped because another branch failed" } })
    }
  }

  async #wait(record: OperationRecord, ready: () => boolean): Promise<void> {
    if (!ready()) {
      record.status = "waiting"
      this.#invocation.host.save(record)
    }
    await this.#invocation.block(this, ready)
  }

  async #attempt<T>(record: OperationRecord, retry: ResolvedRetryPolicy, run: () => Promise<T>): Promise<T> {
    while (true) {
      if (record.wakeAt !== undefined) {
        await this.#wait(record, () => record.arrived !== undefined || this.#now() >= record.wakeAt!)
        delete record.wakeAt
      }
      record.status = "running"
      this.#invocation.host.save(record)
      try {
        const result = await run()
        return this.#stopped ? never() : result
      } catch (error) {
        if (this.#stopped) return never()
        const delay = nextRetryDelay(retry, error, record.attempt, this.#invocation.host.random)
        if (delay === null) throw new OperationError(serializeError(error))
        record.error = serializeError(error)
        record.wakeAt = this.#now() + delay
        record.attempt++
      }
    }
  }
}

function tookAnotherPath(before: OperationRecord | undefined, now: string): NonDeterminismError {
  return new NonDeterminismError(
    `The task took a different path when it was replayed. ` +
      `${before ? `It ran ${before.type} "${before.name}" here before` : "It had nothing here before"}, ` +
      `and now ${now}. Move anything random or time-based into ctx.step. ` +
      "If you changed the code while this run was in progress, start a new run.",
  )
}

function arrivedResult({ arrived }: OperationRecord): Json {
  if ("error" in arrived!) throw new OperationError(arrived.error)
  return arrived!.result
}

function settledResult(record: OperationRecord): Json {
  if (record.status === "failed") {
    throw new OperationError(record.error!, record.timedOut ? "timed-out" : "failed")
  }
  return record.result!
}

function createLogger(write: (line: Pick<LogLine, "level" | "message" | "data">) => void): Logger {
  const at = (level: LogLine["level"]) => (message: string, data?: Record<string, unknown>) =>
    write({ level, message, ...(data && { data }) })
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") }
}
