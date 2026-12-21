import type { Envelope } from "../adapter/engine.ts"
import type { RunStatus } from "../client.ts"
import type { Json } from "../codec.ts"
import type { SerializedError } from "../errors.ts"

export type OperationType = "step" | "sleep" | "call" | "event" | "fan-out" | "branch"

export interface OperationRecord {
  readonly runId: string
  readonly id: string
  readonly name: string
  readonly type: OperationType
  /** The operation this one runs inside, or `""` at the top level. */
  readonly parentId: string
  /** Position among the operations with the same parent. */
  readonly index: number
  readonly startedAt: number
  status: "running" | "waiting" | "completed" | "failed"
  attempt: number
  endedAt?: number
  /** When a waiting operation continues by itself: a sleep ends, a retry is due or an event times out. */
  wakeAt?: number
  result?: Json
  /** The failure, or the last failed attempt while a retry is pending. */
  error?: SerializedError
  timedOut?: boolean
  childRunId?: string
  eventId?: string
  token?: string
  /** An outcome from outside (an event or a child run) that the task has not picked up yet. */
  arrived?: { result: Json } | { error: SerializedError }
  /** When an event gives up waiting. */
  timeoutAt?: number
  notified?: boolean
}

export interface RunState {
  readonly id: string
  readonly taskId: string
  readonly payload: Envelope
  readonly key?: string
  readonly trigger: "api" | "schedule" | "task"
  /** The `ctx.call` that is waiting for this run. */
  readonly parent?: { readonly runId: string; readonly operationId: string }
  readonly startedAt: number
  readonly deadline: number
  status: RunStatus
  /** How many times the task function has been entered. Above 1 means it has been replayed. */
  invocations: number
  endedAt?: number
  output?: Json
  error?: SerializedError
}

export interface LogLine {
  readonly runId: string
  readonly at: number
  readonly level: "debug" | "info" | "warn" | "error"
  readonly message: string
  readonly data?: Record<string, unknown>
  /** The step that logged it, if any. */
  readonly operationId?: string
}

export interface RunFilter {
  taskId?: string
  status?: RunStatus
  limit?: number
}

/** Where the local runtime keeps its state. Synchronous, so a crash can't split an update. */
export interface LocalStore {
  putRun(run: RunState): void
  getRun(id: string): RunState | undefined
  findRunByKey(taskId: string, key: string): RunState | undefined
  /** Newest first. */
  listRuns(filter?: RunFilter): RunState[]
  putOperation(operation: OperationRecord): void
  getOperations(runId: string): OperationRecord[]
  findOperationByToken(token: string): OperationRecord | undefined
  addLog(line: LogLine): void
  getLogs(runId: string): LogLine[]
}

export class MemoryStore implements LocalStore {
  readonly #runs = new Map<string, RunState>()
  readonly #operations = new Map<string, Map<string, OperationRecord>>()
  readonly #logs = new Map<string, LogLine[]>()

  putRun(run: RunState): void {
    this.#runs.set(run.id, structuredClone(run))
  }

  getRun(id: string): RunState | undefined {
    return structuredClone(this.#runs.get(id))
  }

  findRunByKey(taskId: string, key: string): RunState | undefined {
    for (const run of this.#runs.values()) {
      if (run.taskId === taskId && run.key === key) return structuredClone(run)
    }
    return undefined
  }

  listRuns({ taskId, status, limit = Number.POSITIVE_INFINITY }: RunFilter = {}): RunState[] {
    return [...this.#runs.values()]
      .reverse()
      .filter((run) => (!taskId || run.taskId === taskId) && (!status || run.status === status))
      .slice(0, limit)
      .map((run) => structuredClone(run))
  }

  putOperation(operation: OperationRecord): void {
    let operations = this.#operations.get(operation.runId)
    if (!operations) this.#operations.set(operation.runId, (operations = new Map()))
    operations.set(operation.id, structuredClone(operation))
  }

  getOperations(runId: string): OperationRecord[] {
    return structuredClone([...(this.#operations.get(runId)?.values() ?? [])])
  }

  findOperationByToken(token: string): OperationRecord | undefined {
    for (const operations of this.#operations.values()) {
      for (const operation of operations.values()) {
        if (operation.token === token) return structuredClone(operation)
      }
    }
    return undefined
  }

  addLog(line: LogLine): void {
    const lines = this.#logs.get(line.runId)
    if (lines) lines.push(line)
    else this.#logs.set(line.runId, [line])
  }

  getLogs(runId: string): LogLine[] {
    return [...(this.#logs.get(runId) ?? [])]
  }
}
