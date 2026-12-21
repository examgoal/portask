import type { Envelope, PublishRequest, SendRequest, StartRequest } from "../adapter/engine.ts"
import { decode, encode, type Json } from "../codec.ts"
import type { Logger } from "../context.ts"
import { NonRetryableError, serializeError, ValidationError } from "../errors.ts"
import { nextRetryDelay, resolveRetry } from "../retry.ts"
import { parse, type Schema } from "../schema.ts"
import type { AnyTask } from "../task.ts"
import {
  type AnyFn,
  type AnyFunction,
  type AnyQueue,
  type AnySubscriber,
  type AnyTopic,
  delaySeconds,
  type FunctionContext,
  type SendOptions,
  type StartOptions,
} from "./define.ts"
import { type AnyHttp, HttpError, isHttpError, type RawQuery } from "./http.ts"

/** What a platform provides to one call of a function. */
export interface FunctionHost {
  readonly requestId: string
  readonly log: Logger
  start(request: StartRequest): Promise<{ runId: string }>
  publish(request: PublishRequest): Promise<void>
  send(request: SendRequest): Promise<void>
}

/** Checks a message and makes the request that publishes it. */
export async function publishRequest(topic: AnyTopic, message: unknown): Promise<PublishRequest> {
  const what = `message for topic "${topic.id}"`
  await parse(topic.schema, message, what)
  return { topicId: topic.id, message: encode(message, what) }
}

/** Checks a message and makes the request that adds it to its queue. */
export async function sendRequest(queue: AnyQueue, message: unknown, options: SendOptions = {}): Promise<SendRequest> {
  const what = `message for queue "${queue.id}"`
  const seconds = delaySeconds(options)
  await parse(queue.schema, message, what)
  return {
    queueId: queue.id,
    message: encode(message, what),
    ...(seconds !== undefined && { delaySeconds: seconds }),
  }
}

function contextFor<Extra extends object>(
  fn: AnyFunction,
  { requestId, log, ...host }: FunctionHost,
  extra: Extra,
): FunctionContext & Extra {
  const context = {
    functionId: fn.id,
    requestId,
    log,
    async start(task: AnyTask, input?: unknown, { idempotencyKey }: StartOptions = {}) {
      const what = `input for task "${task.id}"`
      if (task.input) await parse(task.input, input, what)
      const payload: Envelope = input === undefined ? { portask: 1 } : { portask: 1, input: encode(input, what) }
      const { runId } = await host.start({ taskId: task.id, payload, ...(idempotencyKey && { idempotencyKey }) })
      return { id: runId, taskId: task.id }
    },
    publish: async (topic: AnyTopic, message: unknown) => host.publish(await publishRequest(topic, message)),
    send: async (queue: AnyQueue, message: unknown, options?: SendOptions) =>
      host.send(await sendRequest(queue, message, options)),
    ...extra,
  }
  return context as unknown as FunctionContext & Extra
}

/** Calls a plain function and returns its encoded result. */
export async function runFn(fn: AnyFn, envelope: Envelope, host: FunctionHost): Promise<Json> {
  // Called by hand. The input is what the trigger would have made of the platform's event.
  if (fn.on) {
    await runEvent(fn, envelope.input === undefined ? undefined : decode(envelope.input), host)
    return encode(undefined)
  }
  const scheduledAt = envelope.scheduledAt === undefined ? undefined : new Date(envelope.scheduledAt)
  let input: unknown
  if (fn.input) {
    input = envelope.input === undefined ? undefined : decode(envelope.input)
    if (envelope.input === undefined && scheduledAt && fn.schedule) {
      const { input: scheduled } = fn.schedule
      input = typeof scheduled === "function" ? await scheduled({ scheduledAt }) : scheduled
    }
    input = await parse(fn.input, input, `input for function "${fn.id}"`)
  }
  const output = await fn.run(input, contextFor(fn, host, scheduledAt ? { scheduledAt } : {}))
  return encode(output, `result of function "${fn.id}"`)
}

/** Calls a function for one event of its `on` trigger. */
export async function runEvent(fn: AnyFn, event: unknown, host: FunctionHost): Promise<void> {
  await fn.run(event, contextFor(fn, host, {}))
}

/** Delivers one message of a topic. Errors are the platform's to retry. */
export async function runSubscriber(fn: AnySubscriber, message: Json, host: FunctionHost): Promise<void> {
  const parsed = await parse(fn.topic.schema, decode(message), `message for topic "${fn.topic.id}"`)
  await fn.run(parsed, contextFor(fn, host, {}))
}

export type QueueOutcome =
  | { readonly status: "completed" }
  /** Deliver the message again after a time. */
  | { readonly status: "retry"; readonly delayMs: number; readonly error: unknown }
  /** Move the message to the dead letter queue. */
  | { readonly status: "dead"; readonly error: unknown }

/** Handles one message of a queue and decides what happens to it. */
export async function runQueue(
  fn: AnyQueue,
  message: Json,
  attempt: number,
  host: FunctionHost,
  random?: () => number,
): Promise<QueueOutcome> {
  try {
    const parsed = await parse(fn.schema, decode(message), `message for queue "${fn.id}"`)
    await fn.run(parsed, contextFor(fn, host, { attempt }))
    return { status: "completed" }
  } catch (error) {
    const delayMs = nextRetryDelay(resolveRetry(fn.retry), error, attempt, random)
    return delayMs === null ? { status: "dead", error } : { status: "retry", delayMs, error }
  }
}

/** Reads the text of a message. Other systems may send something that isn't JSON. */
export function readMessage(text: string): Json {
  try {
    return JSON.parse(text) as Json
  } catch (cause) {
    throw new NonRetryableError("The message is not valid JSON", { cause })
  }
}

/** Answers one request. Never throws: errors become responses. */
export async function runHttp(
  fn: AnyHttp,
  request: Request,
  params: Record<string, string>,
  host: FunctionHost,
): Promise<Response> {
  try {
    const query = readQuery(new URL(request.url).searchParams)
    const input = {
      params,
      query: fn.query ? await parsePart(fn.query, query, "query") : query,
      // A copy, so that the function can still read the original.
      body: fn.body ? await parsePart(fn.body, await readBody(request.clone()), "body") : undefined,
      request,
    }
    return toResponse(await fn.run(input, contextFor(fn, host, {})))
  } catch (error) {
    return errorResponse(error, host.log)
  }
}

/** A request that doesn't fit is the caller's mistake, unlike other validation errors in the function. */
async function parsePart(schema: Schema, value: unknown, what: string): Promise<unknown> {
  try {
    return await parse(schema, value, what)
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error
    throw new HttpError(400, error.message, { details: error.issues, cause: error })
  }
}

function readQuery(params: URLSearchParams): RawQuery {
  const query: RawQuery = Object.create(null)
  for (const name of new Set(params.keys())) {
    const values = params.getAll(name)
    query[name] = values.length > 1 ? values : values[0]
  }
  return { ...query }
}

async function readBody(request: Request): Promise<unknown> {
  const text = await request.text()
  if (text === "") return undefined
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? ""
  if (type === "application/x-www-form-urlencoded") return readQuery(new URLSearchParams(text))
  if (type !== "" && type !== "text/plain" && !/^application\/([\w.+-]+\+)?json$/.test(type)) {
    throw new HttpError(415, `Expected a JSON body, got ${type}`)
  }
  try {
    return JSON.parse(text)
  } catch (cause) {
    throw new HttpError(400, "The body is not valid JSON", { cause })
  }
}

function toResponse(result: unknown): Response {
  if (result === undefined) return new Response(null, { status: 204 })
  // Frameworks can bring a Response class of their own.
  if (result instanceof Response || Object.prototype.toString.call(result) === "[object Response]") {
    return result as Response
  }
  return Response.json(result)
}

function errorResponse(error: unknown, log: Logger): Response {
  if (isHttpError(error)) {
    const { status, message, details, headers } = error
    if (status >= 500) log.error(message, { error: serializeError(error) })
    return Response.json({ error: { message, ...(details !== undefined && { details }) } }, { status, headers })
  }
  log.error(error instanceof Error ? error.message : String(error), { error: serializeError(error) })
  return Response.json({ error: { message: "Internal server error" } }, { status: 500 })
}
