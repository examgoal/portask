import { isDeepStrictEqual } from "node:util"
import type { CallRequest, PublishRequest, SendRequest, StartRequest } from "../adapter/engine.ts"
import { runTask } from "../adapter/run-task.ts"
import type { ClientTransport, RunRecord } from "../client.ts"
import type { Json } from "../codec.ts"
import {
  IdempotencyConflictError,
  NotFoundError,
  PortaskError,
  type SerializedError,
  serializeError,
} from "../errors.ts"
import type { AnyFunction, AnyTopic } from "../functions/define.ts"
import type { AnyTask } from "../task.ts"
import { type Clock, systemClock } from "./clock.ts"
import { type CallLog, type FunctionCall, LocalFunctions } from "./functions.ts"
import { Invocation, type InvocationHost } from "./invocation.ts"
import { type LocalStore, type LogLine, MemoryStore, type OperationRecord, type RunState } from "./store.ts"

export interface LocalRuntimeOptions {
  tasks: Iterable<AnyTask>
  functions?: Iterable<AnyFunction>
  topics?: Iterable<AnyTopic>
  store?: LocalStore
  clock?: Clock
  random?: () => number
  /** Called after a run, one of its operations or its logs change. */
  onChange?: (runId: string) => void
  onLog?: (line: LogLine) => void
  /** Called when a call of a plain function starts and when it ends. */
  onCall?: (call: FunctionCall) => void
  onCallLog?: (call: FunctionCall, line: CallLog) => void
  /** Takes messages instead of delivering them, for tests. */
  outbox?: Pick<ClientTransport, "publish" | "send">
  /** Lets tasks use other tasks that are not in `tasks`. For tests; deployed tasks must all be listed. */
  allowUnlisted?: boolean
  /** Replaces the function of steps with a given name, for tests. */
  mockStep?: (name: string) => (() => Promise<Json>) | undefined
}

type StartOptions = Pick<RunState, "trigger" | "parent">

/** Runs tasks and functions in this process with the same behaviour as the deployed platforms. */
export class LocalRuntime implements ClientTransport {
  readonly functions: LocalFunctions
  readonly #store: LocalStore
  readonly #clock: Clock
  readonly #options: LocalRuntimeOptions
  /** Operations of unfinished runs. The live objects that invocations change. */
  readonly #records = new Map<string, Map<string, OperationRecord>>()
  readonly #invocations = new Map<string, Invocation>()
  readonly #timers = new Map<string, () => void>()
  #tasks: Map<string, AnyTask>
  #idleWaiters: (() => void)[] = []
  #closed = false

  constructor(options: LocalRuntimeOptions) {
    this.#options = options
    this.#store = options.store ?? new MemoryStore()
    this.#clock = options.clock ?? systemClock
    this.#tasks = indexTasks(options.tasks)
    this.functions = new LocalFunctions({
      functions: options.functions ?? [],
      topics: options.topics ?? [],
      clock: this.#clock,
      ...(options.random && { random: options.random }),
      ...(options.onCall && { onCall: options.onCall }),
      ...(options.onCallLog && { onCallLog: options.onCallLog }),
      start: (request) => this.start(request),
    })
  }

  get tasks(): AnyTask[] {
    return [...this.#tasks.values()]
  }

  /** Swaps in reloaded tasks. Runs in progress use them from their next invocation. */
  setTasks(tasks: Iterable<AnyTask>): void {
    this.#tasks = indexTasks(tasks)
  }

  /** Continues every unfinished run in the store. Call once after a restart. */
  resume(): number {
    const runs = this.#store.listRuns({ status: "running" }).reverse()
    for (const run of runs) this.#invoke(run.id)
    return runs.length
  }

  async start(
    { taskId, payload, idempotencyKey: key }: StartRequest,
    { trigger, parent }: StartOptions = { trigger: "api" },
  ): Promise<{ runId: string }> {
    const task = this.#tasks.get(taskId)
    if (!task)
      throw new NotFoundError(`There is no task "${taskId}". Known tasks: ${[...this.#tasks.keys()].join(", ")}`)
    if (key) {
      const existing = this.#store.findRunByKey(taskId, key)
      if (existing && !isDeepStrictEqual(existing.payload, payload)) {
        throw new IdempotencyConflictError(
          `Idempotency key "${key}" was already used for task "${taskId}" with a different input`,
        )
      }
      if (existing) return { runId: existing.id }
    }
    const now = this.#clock.now()
    const run: RunState = {
      id: `run_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`,
      taskId,
      payload,
      trigger,
      startedAt: now,
      deadline: now + task.maxDurationMs,
      status: "running",
      invocations: 0,
      ...(key && { key }),
      ...(parent && { parent }),
    }
    this.#store.putRun(run)
    this.#changed(run.id)
    this.#invoke(run.id)
    return { runId: run.id }
  }

  async get(runId: string): Promise<RunRecord> {
    const { id, taskId, status, startedAt, endedAt, output, error } = this.#run(runId)
    return {
      id,
      taskId,
      status,
      startedAt: new Date(startedAt),
      ...(endedAt !== undefined && { endedAt: new Date(endedAt) }),
      ...(output !== undefined && { output }),
      ...(error && { error }),
    }
  }

  async cancel(runId: string): Promise<void> {
    if (this.#run(runId).status !== "running") return
    this.#finish(runId, { status: "cancelled", error: { name: "PortaskError", message: "The run was cancelled" } })
  }

  async completeEvent(token: string, payload: Json): Promise<void> {
    this.#arrive(this.#eventRecord(token), { result: payload })
  }

  async failEvent(token: string, error: SerializedError): Promise<void> {
    this.#arrive(this.#eventRecord(token), { error })
  }

  publish(request: PublishRequest): Promise<void> {
    return (this.#options.outbox ?? this.functions).publish(request)
  }

  send(request: SendRequest): Promise<void> {
    return (this.#options.outbox ?? this.functions).send(request)
  }

  call(request: CallRequest): Promise<Json> {
    return this.functions.call(request)
  }

  /** Resolves when no task code is running: every run is finished or waiting. */
  async idle(): Promise<void> {
    if (this.#invocations.size > 0) await new Promise<void>((resolve) => this.#idleWaiters.push(resolve))
  }

  /** Stops timers and running code. Unfinished runs stay in the store and can be resumed later. */
  close(): void {
    this.#closed = true
    this.functions.close()
    for (const cancel of this.#timers.values()) cancel()
    for (const invocation of this.#invocations.values()) invocation.root.stop(new Error("The runtime was closed"))
    this.#timers.clear()
    this.#invocations.clear()
  }

  /** Runs the task function from the top, or lets the invocation in progress look again. */
  #invoke(runId: string): void {
    if (this.#closed) return
    const current = this.#invocations.get(runId)
    if (current) {
      current.wake()
      this.#arm(runId)
      return
    }
    const run = this.#run(runId)
    if (run.status !== "running") return
    if (this.#clock.now() >= run.deadline) {
      this.#expire(runId)
      return
    }
    const task = this.#tasks.get(run.taskId)
    if (!task) {
      const { name, message } = new NotFoundError(`Task "${run.taskId}" no longer exists`)
      this.#finish(runId, { status: "failed", error: { name, message } })
      return
    }
    run.invocations++
    this.#store.putRun(run)
    const invocation = new Invocation(runId, this.#recordsOf(runId), this.#hostFor(runId))
    this.#invocations.set(runId, invocation)
    this.#arm(runId)
    void this.#follow(run, task, invocation)
  }

  async #follow(run: RunState, task: AnyTask, invocation: Invocation): Promise<void> {
    const result = runTask(task, {
      engine: invocation.root,
      runId: run.id,
      payload: run.payload,
      start: (request, child) => {
        this.#allow(child)
        return this.start(request, { trigger: "task" })
      },
      publish: (request) => this.publish(request),
      send: (request) => this.send(request),
    }).then(
      (output) => ({ status: "completed" as const, output }),
      (error) => ({ status: "failed" as const, error: serializeError(error) }),
    )
    const ended = invocation.ended.then((error) => error && { status: "failed" as const, error: serializeError(error) })
    const outcome = await Promise.race([result, ended])
    // Cancelled, timed out or closed in the meantime.
    if (this.#invocations.get(run.id) !== invocation) return
    if (outcome) return this.#finish(run.id, outcome)
    invocation.root.stop()
    this.#invocations.delete(run.id)
    // Something may have become ready between suspending and getting here.
    const now = this.#clock.now()
    const ready = [...this.#recordsOf(run.id).values()].some(
      ({ status, wakeAt, arrived }) => status === "waiting" && (arrived || (wakeAt !== undefined && wakeAt <= now)),
    )
    if (ready) this.#invoke(run.id)
    else this.#arm(run.id)
    this.#checkIdle()
  }

  #finish(runId: string, outcome: Pick<RunState, "status" | "output" | "error">): void {
    const run = { ...this.#run(runId), ...outcome, endedAt: this.#clock.now() }
    this.#store.putRun(run)
    this.#invocations.get(runId)?.root.stop(new Error(`The run is ${run.status}`))
    this.#invocations.delete(runId)
    this.#records.delete(runId)
    this.#timers.get(runId)?.()
    this.#timers.delete(runId)
    this.#changed(runId)
    if (run.parent && this.#run(run.parent.runId).status === "running") {
      const record = this.#recordsOf(run.parent.runId).get(run.parent.operationId)
      if (record && record.endedAt === undefined) {
        this.#arrive(record, run.error ? { error: run.error } : { result: run.output! })
      }
    }
    this.#checkIdle()
  }

  #expire(runId: string): void {
    this.#finish(runId, {
      status: "timed-out",
      error: { name: "PortaskError", message: "The run took longer than its maxDuration" },
    })
  }

  #arrive(record: OperationRecord, arrived: NonNullable<OperationRecord["arrived"]>): void {
    if (record.endedAt !== undefined) return
    record.arrived = arrived
    this.#store.putOperation(record)
    this.#changed(record.runId)
    this.#invoke(record.runId)
  }

  #eventRecord(token: string): OperationRecord {
    const stored = this.#store.findOperationByToken(token)
    if (!stored) throw new NotFoundError(`No task is waiting for event token "${token}"`)
    const running = this.#run(stored.runId).status === "running"
    const record = running ? this.#recordsOf(stored.runId).get(stored.id)! : stored
    if (!running || record.endedAt !== undefined || record.arrived) {
      throw new NotFoundError(`Event "${stored.eventId}" is no longer waiting: it was completed, failed or timed out`)
    }
    return record
  }

  /** Sets the run's timer for the next thing it is waiting for. */
  #arm(runId: string): void {
    this.#timers.get(runId)?.()
    let next = this.#run(runId).deadline
    for (const { status, wakeAt } of this.#recordsOf(runId).values()) {
      if (status === "waiting" && wakeAt !== undefined) next = Math.min(next, wakeAt)
    }
    const fire = () => {
      this.#timers.delete(runId)
      if (this.#clock.now() >= this.#run(runId).deadline) this.#expire(runId)
      else this.#invoke(runId)
    }
    this.#timers.set(runId, this.#clock.at(next, fire))
  }

  #hostFor(runId: string): InvocationHost {
    return {
      now: () => this.#clock.now(),
      random: this.#options.random ?? Math.random,
      save: (record) => {
        this.#store.putOperation(record)
        // A wait that starts while another branch keeps the invocation alive needs its own timer.
        if (record.status === "waiting" && this.#invocations.has(runId)) this.#arm(runId)
        this.#changed(runId)
      },
      ...(this.#options.mockStep && { mockStep: this.#options.mockStep }),
      startChild: (record, { taskId, task, payload }) => {
        this.#allow(task)
        const parent = { runId, operationId: record.id }
        this.start({ taskId, payload }, { trigger: "task", parent }).then(
          (child) => {
            record.childRunId = child.runId
            this.#store.putOperation(record)
          },
          (error) => this.#arrive(record, { error: serializeError(error) }),
        )
      },
      log: (line) => {
        const full = { ...line, runId, at: this.#clock.now() }
        this.#store.addLog(full)
        this.#options.onLog?.(full)
        this.#changed(runId)
      },
    }
  }

  #allow(task: AnyTask): void {
    if (this.#options.allowUnlisted && !this.#tasks.has(task.id)) this.#tasks.set(task.id, task)
  }

  #run(runId: string): RunState {
    const run = this.#store.getRun(runId)
    if (!run) throw new NotFoundError(`There is no run "${runId}"`)
    return run
  }

  #recordsOf(runId: string): Map<string, OperationRecord> {
    let records = this.#records.get(runId)
    if (!records) {
      records = new Map(this.#store.getOperations(runId).map((record) => [record.id, record]))
      this.#records.set(runId, records)
    }
    return records
  }

  #changed(runId: string): void {
    this.#options.onChange?.(runId)
  }

  #checkIdle(): void {
    if (this.#invocations.size > 0) return
    const waiters = this.#idleWaiters
    this.#idleWaiters = []
    for (const resolve of waiters) resolve()
  }
}

function indexTasks(tasks: Iterable<AnyTask>): Map<string, AnyTask> {
  const out = new Map<string, AnyTask>()
  for (const task of tasks) {
    const other = out.get(task.id)
    if (other && other !== task) throw new PortaskError(`Two tasks have the id "${task.id}"`)
    out.set(task.id, task)
  }
  return out
}
