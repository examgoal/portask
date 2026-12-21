import type { CallRequest, Envelope, PublishRequest, SendRequest, StartRequest } from "./adapter/engine.ts"
import { decode, encode, type Json } from "./codec.ts"
import { type Duration, durationToMs } from "./duration.ts"
import { deserializeError, PortaskError, type SerializedError, serializeError } from "./errors.ts"
import { type AnyEvent, type EventInput, type EventToken, isEvent } from "./event.ts"
import {
  type AnyFn,
  type AnyQueue,
  type AnyTopic,
  delaySeconds,
  type FnInput,
  type FnOutput,
  type QueueMessage,
  type SendOptions,
  type TopicMessage,
} from "./functions/define.ts"
import { publishRequest, sendRequest } from "./functions/handle.ts"
import { parse } from "./schema.ts"
import { type AnyTask, type InputArgs, isTask, type RunHandle, type TaskInput, type TaskOutput } from "./task.ts"

export type RunStatus = "running" | "completed" | "failed" | "cancelled" | "timed-out"

/** A run as a platform reports it. */
export interface RunRecord {
  id: string
  taskId: string
  status: RunStatus
  startedAt: Date
  endedAt?: Date
  /** Encoded. Set when `status` is `"completed"`. */
  output?: Json
  error?: SerializedError
}

/** How a client reaches the platform that runs the tasks. */
export interface ClientTransport {
  start(request: StartRequest): Promise<{ runId: string }>
  get(runId: string): Promise<RunRecord>
  cancel(runId: string): Promise<void>
  completeEvent(token: EventToken, payload: Json): Promise<void>
  failEvent(token: EventToken, error: SerializedError): Promise<void>
  publish(request: PublishRequest): Promise<void>
  send(request: SendRequest): Promise<void>
  /** Calls a plain function and resolves with its encoded result. */
  call(request: CallRequest): Promise<Json>
}

interface RunBase<Id extends string> {
  readonly id: string
  readonly taskId: Id
  readonly startedAt: Date
}

/** A run's state. Check `status` to reach `output` or `error`. */
export type Run<Output = unknown, Id extends string = string> =
  (RunBase<Id> & { readonly status: "running" }) | FinishedRun<Output, Id>

export type FinishedRun<Output = unknown, Id extends string = string> =
  | (RunBase<Id> & { readonly status: "completed"; readonly endedAt: Date; readonly output: Output })
  | (RunBase<Id> & {
      readonly status: "failed" | "cancelled" | "timed-out"
      readonly endedAt: Date
      readonly error: Error
    })

export interface TriggerOptions {
  /**
   * Triggering the same task again with the same key returns the first run instead of starting
   * another. Reusing a key with a different input throws an `IdempotencyConflictError`.
   */
  idempotencyKey?: string
}

export interface WaitOptions {
  /** Throws when the run has not finished after this long. Default `"1m"`. */
  timeout?: Duration
  /** How often to check. Default `"1s"`. */
  interval?: Duration
}

type TasksIn<M> = { [K in keyof M as M[K] extends AnyTask ? M[K]["id"] : never]: M[K] }
type EventsIn<M> = { [K in keyof M as M[K] extends AnyEvent ? M[K]["id"] : never]: M[K] }
type TopicsIn<M> = { [K in keyof M as M[K] extends AnyTopic ? M[K]["id"] : never]: M[K] }
type QueuesIn<M> = { [K in keyof M as M[K] extends AnyQueue ? M[K]["id"] : never]: M[K] }
type FnsIn<M> = { [K in keyof M as M[K] extends AnyFn ? M[K]["id"] : never]: M[K] }
type OrOptions<Args extends unknown[]> = [...Args, options?: TriggerOptions]

export interface Client<M> {
  /**
   * Starts a run and returns a handle to it. Pass a task's ID, or the task itself to also check the
   * input before sending it.
   */
  trigger<Id extends keyof TasksIn<M> & string>(
    id: Id,
    ...args: OrOptions<InputArgs<TaskInput<TasksIn<M>[Id]>>>
  ): Promise<RunHandle<Id, TaskOutput<TasksIn<M>[Id]>>>
  trigger<T extends AnyTask>(
    task: T,
    ...args: OrOptions<InputArgs<TaskInput<T>>>
  ): Promise<RunHandle<T["id"], TaskOutput<T>>>

  /** Sends a message to every subscriber of a topic. Pass the topic itself to also check the message first. */
  publish<Id extends keyof TopicsIn<M> & string>(id: Id, message: TopicMessage<TopicsIn<M>[Id]>): Promise<void>
  publish<T extends AnyTopic>(topic: T, message: TopicMessage<T>): Promise<void>

  /** Adds a message to a queue. Pass the queue itself to also check the message first. */
  send<Id extends keyof QueuesIn<M> & string>(
    id: Id,
    message: QueueMessage<QueuesIn<M>[Id]>,
    options?: SendOptions,
  ): Promise<void>
  send<Q extends AnyQueue>(queue: Q, message: QueueMessage<Q>, options?: SendOptions): Promise<void>

  /** Calls a plain function, waits for it and returns its result. Throws what the function threw. */
  call<Id extends keyof FnsIn<M> & string>(
    id: Id,
    ...input: InputArgs<FnInput<FnsIn<M>[Id]>>
  ): Promise<FnOutput<FnsIn<M>[Id]>>
  call<F extends AnyFn>(fn: F, ...input: InputArgs<FnInput<F>>): Promise<FnOutput<F>>

  readonly runs: {
    get<Id extends string, Output>(run: RunHandle<Id, Output>): Promise<Run<Output, Id>>
    get(runId: string): Promise<Run>
    /** Polls until the run finishes. */
    wait<Id extends string, Output>(run: RunHandle<Id, Output>, options?: WaitOptions): Promise<FinishedRun<Output, Id>>
    /** Stops the run. A step in progress may still finish. */
    cancel(run: RunHandle | string): Promise<void>
  }

  readonly events: {
    /** Completes a wait. Pass the event itself to also check the payload before sending it. */
    complete<Id extends keyof EventsIn<M> & string>(
      id: Id,
      token: EventToken,
      payload: EventInput<EventsIn<M>[Id]>,
    ): Promise<void>
    complete<E extends AnyEvent>(event: E, token: EventToken, payload: EventInput<E>): Promise<void>
    /** Fails a wait. The task gets an `EventFailedError`. */
    fail(token: EventToken, reason: string): Promise<void>
  }
}

/**
 * Creates a typed client.
 *
 * @example
 * import type * as tasks from "./tasks"
 * const client = createClient<typeof tasks>(aws({ app: "shop", stage: "prod" }))
 */
export function createClient<M = Record<never, never>>(transport: ClientTransport): Client<M> {
  const get = async (run: RunHandle | string) => toRun(await transport.get(idOf(run)))
  const client = {
    async trigger(target: AnyTask | string, input?: unknown, options: TriggerOptions = {}) {
      const taskId = typeof target === "string" ? target : target.id
      const what = `input for task "${taskId}"`
      if (isTask(target) && target.input) await parse(target.input, input, what)
      const payload: Envelope = input === undefined ? { portask: 1 } : { portask: 1, input: encode(input, what) }
      const { idempotencyKey } = options
      if (idempotencyKey === "") throw new TypeError("idempotencyKey must not be empty")
      const { runId } = await transport.start({ taskId, payload, ...(idempotencyKey && { idempotencyKey }) })
      return { id: runId, taskId }
    },
    async publish(target: AnyTopic | string, message: unknown) {
      await transport.publish(
        typeof target === "string"
          ? { topicId: target, message: encode(message, `message for topic "${target}"`) }
          : await publishRequest(target, message),
      )
    },
    async send(target: AnyQueue | string, message: unknown, options: SendOptions = {}) {
      if (typeof target !== "string") return transport.send(await sendRequest(target, message, options))
      const seconds = delaySeconds(options)
      await transport.send({
        queueId: target,
        message: encode(message, `message for queue "${target}"`),
        ...(seconds !== undefined && { delaySeconds: seconds }),
      })
    },
    async call(target: AnyFn | string, input?: unknown) {
      const functionId = typeof target === "string" ? target : target.id
      const what = `input for function "${functionId}"`
      if (typeof target !== "string" && target.input) await parse(target.input, input, what)
      const payload: Envelope = input === undefined ? { portask: 1 } : { portask: 1, input: encode(input, what) }
      return decode(await transport.call({ functionId, payload }))
    },
    runs: {
      get,
      async wait(run: RunHandle | string, { timeout = "1m", interval = "1s" }: WaitOptions = {}) {
        const deadline = Date.now() + durationToMs(timeout)
        while (true) {
          const current = await get(run)
          if (current.status !== "running") return current
          const left = deadline - Date.now()
          if (left <= 0) throw new PortaskError(`Run ${idOf(run)} was still running after ${timeout}`)
          await new Promise((resolve) => setTimeout(resolve, Math.min(left, durationToMs(interval))))
        }
      },
      cancel: (run: RunHandle | string) => transport.cancel(idOf(run)),
    },
    events: {
      async complete(target: AnyEvent | string, token: EventToken, payload: unknown) {
        const what = `payload for event "${isEvent(target) ? target.id : target}"`
        if (isEvent(target)) await parse(target.schema, payload, what)
        await transport.completeEvent(token, encode(payload, what))
      },
      fail: (token: EventToken, reason: string) => {
        const { name, message } = serializeError(reason)
        return transport.failEvent(token, { name, message })
      },
    },
  }
  return client as unknown as Client<M>
}

const idOf = (run: RunHandle | string): string => (typeof run === "string" ? run : run.id)

function toRun({ id, taskId, status, startedAt, endedAt, output, error }: RunRecord): Run {
  const base = { id, taskId, startedAt }
  if (status === "running") return { ...base, status }
  const ended = { ...base, endedAt: endedAt ?? startedAt }
  if (status === "completed") return { ...ended, status, output: output === undefined ? undefined : decode(output) }
  return { ...ended, status, error: deserializeError(error ?? { name: "PortaskError", message: `Run ${status}` }) }
}
