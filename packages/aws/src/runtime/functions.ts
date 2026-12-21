import type { LambdaClient } from "@aws-sdk/client-lambda"
import type { AnyFunction, Logger } from "portask"
import {
  type ClientTransport,
  type FunctionHost,
  isNonRetryable,
  type QueueOutcome,
  readEnvelope,
  readMessage,
  runEvent,
  runFn,
  runHttp,
  runQueue,
  runSubscriber,
  serializeError,
} from "portask/adapter"
import { sourceOf } from "../events.ts"
import { createMessenger, type Messenger } from "../messages.ts"
import { deadLetterName, locationOf, queueName, type Target } from "../naming.ts"

export interface FunctionHandlerOptions extends Target {
  /** Whether Lambda hands events that fail for good to a dead letter queue. */
  deadLetter?: boolean
  /** How the function reaches tasks, topics and queues. Default: AWS. */
  transport?: Partial<Pick<ClientTransport, "start" | "publish" | "send">>
  messenger?: Messenger
}

interface LambdaContext {
  awsRequestId: string
  invokedFunctionArn: string
}

type LambdaHandler = (event: any, context: LambdaContext) => Promise<unknown>

/**
 * SQS keeps a message invisible for 12 hours at most, counted from its delivery. This leaves out the
 * longest time that a function can take, and some room.
 */
const MAX_RETRY_DELAY_S = 42_000
/** Lambda refuses larger responses, and API Gateway then only says "Internal Server Error". */
const MAX_RESPONSE_BYTES = 6_000_000

/** Wraps a plain function as a Lambda handler. `portask deploy` generates the call to this. */
export function createFunctionHandler(fn: AnyFunction, options: FunctionHandlerOptions): LambdaHandler {
  let lambda: LambdaClient | undefined
  let arn = ""
  const messenger = options.messenger ?? createMessenger({ target: options, locate: async () => locationOf(arn) })
  const { transport = {} } = options

  const hostFor = (requestId: string): FunctionHost => ({
    requestId,
    log: createLogger({ requestId, functionId: fn.id }),
    start: async (request) => {
      if (transport.start) return transport.start(request)
      // Loaded on first use, because the SDK would otherwise make every cold start slower.
      const { createLambda, startRun } = await import("../client.ts")
      lambda ??= createLambda({})
      const { runId } = await startRun(lambda, options, request)
      return { runId }
    },
    publish: (request) => (transport.publish ?? messenger.publish)(request),
    send: (request) => (transport.send ?? messenger.send)(request),
  })

  /** Lambda tries a failed event again, whatever the error. When that is no use, the event is done. */
  const unlessPointless = async (host: FunctionHost, run: () => Promise<unknown>): Promise<void> => {
    try {
      await run()
    } catch (error) {
      if (options.deadLetter || !isNonRetryable(error)) throw error
      host.log.error(`Gave up on this event: ${messageOf(error)}`, { error: serializeError(error) })
    }
  }

  const handle: LambdaHandler = async (event, { awsRequestId }) => {
    switch (fn.kind) {
      case "http": {
        const host = hostFor(event.requestContext?.requestId ?? awsRequestId)
        return fromResponse(await runHttp(fn, toRequest(event), event.pathParameters ?? {}, host), host.log)
      }
      case "subscriber":
        for (const { Sns: sns } of event.Records) {
          const host = hostFor(sns.MessageId)
          await unlessPointless(host, async () => runSubscriber(fn, readMessage(sns.Message), host))
        }
        return
      case "queue": {
        const deadLetters = deadLetterName(queueName(options, fn.id))
        return consume(event.Records, async (record) => {
          const host = hostFor(record.messageId)
          const attempt = Number(record.attributes.ApproximateReceiveCount)
          let outcome: QueueOutcome
          try {
            outcome = await runQueue(fn, readMessage(record.body), attempt, host)
          } catch (error) {
            outcome = { status: "dead", error }
          }
          return settle(messenger, record, outcome, deadLetters, host.log)
        })
      }
      case "fn": {
        const { on } = fn
        const isCall = event?.portask !== undefined
        if (on && !isCall) {
          if (sourceOf(on)?.kind === "queue") {
            return consumeInOrder(event.Records, async (record) => {
              const host = hostFor(record.messageId)
              try {
                for (const message of on.read({ Records: [record] })) await runEvent(fn, message, host)
                return true
              } catch (error) {
                host.log.error(messageOf(error), { error: serializeError(error) })
                return false
              }
            })
          }
          const host = hostFor(awsRequestId)
          for (const item of on.read(event)) await unlessPointless(host, () => runEvent(fn, item, host))
          return
        }
        const host = hostFor(awsRequestId)
        const envelope = readEnvelope(event)
        if (envelope.scheduledAt !== undefined) return unlessPointless(host, () => runFn(fn, envelope, host))
        return runFn(fn, envelope, host)
      }
    }
  }

  return (event, context) => {
    arn = context.invokedFunctionArn
    return handle(event, context)
  }
}

interface SqsRecord {
  messageId: string
  receiptHandle: string
  body: string
  attributes: { ApproximateReceiveCount: string }
  eventSourceARN: string
}

/** Handles a batch and names the messages that SQS should keep. */
async function consume(records: SqsRecord[], handle: (record: SqsRecord) => Promise<boolean>) {
  const failed = await Promise.all(records.map(async (record) => ((await handle(record)) ? [] : [record.messageId])))
  return { batchItemFailures: failed.flat().map((itemIdentifier) => ({ itemIdentifier })) }
}

/** Handles one message after the other. In a FIFO queue, those after a failed one have to wait for it. */
async function consumeInOrder(records: SqsRecord[], handle: (record: SqsRecord) => Promise<boolean>) {
  const failed: SqsRecord[] = []
  for (const [index, record] of records.entries()) {
    if (await handle(record)) continue
    if (!record.eventSourceARN.endsWith(".fifo")) failed.push(record)
    else {
      failed.push(...records.slice(index))
      break
    }
  }
  return { batchItemFailures: failed.map(({ messageId }) => ({ itemIdentifier: messageId })) }
}

/** What SQS refuses in a text, which error messages can have, such as the colors of a terminal. */
const FORBIDDEN = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu

/** Does what the outcome of a message asks for. Returns whether the message is done with. */
async function settle(
  messenger: Messenger,
  record: SqsRecord,
  outcome: QueueOutcome,
  deadLetters: string,
  log: Logger,
): Promise<boolean> {
  if (outcome.status === "completed") return true
  const error = serializeError(outcome.error)
  const sqs = await import("@aws-sdk/client-sqs")
  const client = await messenger.sqs()
  if (outcome.status === "retry") {
    const seconds = Math.min(Math.ceil(outcome.delayMs / 1_000), MAX_RETRY_DELAY_S)
    log.warn(`${error.message}. Trying again in ${seconds}s`, { error })
    // Without this the message comes back too, only later: when its visibility timeout is over.
    const change = async () =>
      client.send(
        new sqs.ChangeMessageVisibilityCommand({
          QueueUrl: await messenger.queueUrl(record.eventSourceARN.split(":")[5]!),
          ReceiptHandle: record.receiptHandle,
          VisibilityTimeout: seconds,
        }),
      )
    await change().catch((cause) => log.warn(`Could not set the time of the next attempt: ${messageOf(cause)}`))
    return false
  }
  log.error(`${error.message}. Moving the message to the dead letter queue`, { error })
  try {
    const message = { QueueUrl: await messenger.queueUrl(deadLetters), MessageBody: record.body }
    const text = `${error.name}: ${error.message}`.slice(0, 1_000).replace(FORBIDDEN, "")
    const MessageAttributes = {
      error: { DataType: "String", StringValue: text },
      messageId: { DataType: "String", StringValue: record.messageId },
    }
    await client.send(new sqs.SendMessageCommand({ ...message, MessageAttributes })).catch((cause) => {
      // The message may only fit without them. The error is in the log too.
      if (cause.$fault !== "client") throw cause
      return client.send(new sqs.SendMessageCommand(message))
    })
    return true
  } catch (cause) {
    // SQS moves it there by itself once it was received often enough.
    log.error(`Could not move the message: ${messageOf(cause)}`)
    return false
  }
}

interface HttpEvent {
  rawPath: string
  rawQueryString?: string
  cookies?: string[]
  headers: Record<string, string>
  requestContext: { domainName: string; http: { method: string } }
  body?: string
  isBase64Encoded: boolean
}

export function toRequest(event: HttpEvent): Request {
  const { rawPath, rawQueryString, cookies, headers, requestContext, body, isBase64Encoded } = event
  const { method } = requestContext.http
  const host = headers.host ?? requestContext.domainName
  // Characters that would end the path, in case API Gateway has decoded it.
  const path = rawPath.replace(/\?/g, "%3F").replace(/#/g, "%23")
  const empty = method === "GET" || method === "HEAD" || body === undefined
  return new Request(`https://${host}${path}${rawQueryString ? `?${rawQueryString}` : ""}`, {
    method,
    headers: { ...headers, ...(cookies?.length && { cookie: cookies.join("; ") }) },
    ...(!empty && { body: isBase64Encoded ? new Uint8Array(Buffer.from(body, "base64")) : body }),
  })
}

export async function fromResponse(response: Response, log: Logger) {
  const headers: Record<string, string> = {}
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") headers[name] = value
  })
  const cookies = response.headers.getSetCookie()
  const body = await response.arrayBuffer()
  const text = utf8(body)
  const answer = {
    statusCode: response.status,
    headers,
    ...(cookies.length > 0 && { cookies }),
    body: text ?? Buffer.from(body).toString("base64"),
    isBase64Encoded: text === undefined,
  }
  // As JSON, one character takes six bytes at most, so most answers don't need measuring.
  const isSmall = answer.body.length * 6 <= MAX_RESPONSE_BYTES
  if (isSmall || Buffer.byteLength(JSON.stringify(answer)) <= MAX_RESPONSE_BYTES) return answer
  const size = (body.byteLength / 1_000_000).toFixed(1)
  log.error(
    `The response is ${size} MB. As JSON, it is over Lambda's limit of 6 MB. Send a link to the content instead.`,
  )
  return {
    statusCode: 500,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ error: { message: "Internal server error" } }),
    isBase64Encoded: false,
  }
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/** `undefined` if the bytes aren't text, which has to be sent as base64. */
function utf8(bytes: ArrayBuffer): string | undefined {
  try {
    return decoder.decode(bytes)
  } catch {
    return undefined
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const LEVELS = ["DEBUG", "INFO", "WARN", "ERROR"]

/** One JSON object per line, with the fields that the logs of tasks have. */
function createLogger(fields: Record<string, string>): Logger {
  const lowest = Math.max(0, LEVELS.indexOf(process.env.AWS_LAMBDA_LOG_LEVEL?.toUpperCase() ?? ""))
  const at = (name: string) => (message: string, data?: Record<string, unknown>) => {
    if (LEVELS.indexOf(name) < lowest) return
    const line = { ...fields, timestamp: new Date().toISOString(), level: name, message }
    const stream = name === "ERROR" || name === "WARN" ? process.stderr : process.stdout
    stream.write(`${toJson({ ...line, ...(data && { data }) }) ?? JSON.stringify(line)}\n`)
  }
  return { debug: at("DEBUG"), info: at("INFO"), warn: at("WARN"), error: at("ERROR") }
}

/** Logging must never fail the function, whatever it is given. */
function toJson(value: unknown): string | undefined {
  try {
    return JSON.stringify(value, (_, item) =>
      item instanceof Error ? serializeError(item) : typeof item === "bigint" ? item.toString() : item,
    )
  } catch {
    return undefined
  }
}
