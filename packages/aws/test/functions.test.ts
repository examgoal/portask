import {
  createClient,
  fn,
  http,
  NonRetryableError,
  NotFoundError,
  queue,
  RetryAfterError,
  subscribe,
  topic,
  unchecked,
} from "portask"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { eventBridge, s3, sns, sqs } from "../src/events.ts"
import { aws } from "../src/index.ts"
import { createMessenger } from "../src/messages.ts"
import { createFunctionHandler } from "../src/runtime/functions.ts"

const target = { app: "shop", stage: "prod" }
const lambdaContext = {
  awsRequestId: "request-1",
  invokedFunctionArn: "arn:aws:lambda:eu-west-1:123456789012:function:shop_prod_x:live",
}

type Call = { name: string; input: any }
let calls: Call[]
let answers: Record<string, (input: any) => unknown>
const client = {
  async send(command: { constructor: { name: string }; input: any }) {
    const name = command.constructor.name.replace("Command", "")
    calls.push({ name, input: command.input })
    return answers[name]?.(command.input) ?? {}
  },
} as any
const failWith = (name: string) => () => {
  throw Object.assign(new Error(name), { name })
}
const messenger = () =>
  createMessenger({
    target,
    sns: client,
    sqs: client,
    locate: async () => ({ partition: "aws", region: "eu-west-1", account: "123456789012" }),
  })
const handler = (definition: Parameters<typeof createFunctionHandler>[0], options = {}) => {
  const handle = createFunctionHandler(definition, { ...target, messenger: messenger(), ...options })
  return (event: unknown): Promise<any> => handle(event, lambdaContext)
}

let lines: any[]
beforeEach(() => {
  calls = []
  answers = { GetQueueUrl: ({ QueueName }) => ({ QueueUrl: `https://sqs/${QueueName}` }) }
  lines = []
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation((text) => lines.push(JSON.parse(String(text))) > 0)
  }
})
afterEach(() => void vi.restoreAllMocks())

/** What an HTTP API sends, with payload format 2.0. */
const httpEvent = (method: string, rawPath: string, rest: object = {}) => ({
  version: "2.0",
  routeKey: "GET /",
  rawPath,
  rawQueryString: "",
  headers: { host: "api.example", "content-type": "application/json" },
  requestContext: { requestId: "r1", domainName: "api.example", http: { method, path: rawPath, sourceIp: "1.2.3.4" } },
  isBase64Encoded: false,
  ...rest,
})

describe("http handler", () => {
  it("turns an API Gateway event into a request and back", async () => {
    const seen: any[] = []
    const update = http({
      id: "update",
      route: "PUT /orders/{id}",
      body: z.object({ total: z.number() }),
      run: async ({ params, query, body, request }) => {
        seen.push(params, query, body, request.url, request.headers.get("cookie"), await request.text())
        const headers = new Headers({ "x-a": "1" })
        headers.append("set-cookie", "a=1; Path=/")
        headers.append("set-cookie", "b=2")
        return Response.json({ ok: "é" }, { status: 201, headers })
      },
    })
    const response = await handler(update)(
      httpEvent("PUT", "/orders/a b", {
        rawQueryString: "tag=a&tag=b%2Cc",
        // API Gateway joins repeated names with commas here, which can't be undone.
        queryStringParameters: { tag: "a,b,c" },
        pathParameters: { id: "a b" },
        cookies: ["x=1", "y=2"],
        body: Buffer.from('{"total":2}').toString("base64"),
        isBase64Encoded: true,
      }),
    )
    expect(seen).toEqual([
      { id: "a b" },
      { tag: ["a", "b,c"] },
      { total: 2 },
      "https://api.example/orders/a%20b?tag=a&tag=b%2Cc",
      "x=1; y=2",
      '{"total":2}',
    ])
    expect(response).toEqual({
      statusCode: 201,
      headers: { "content-type": "application/json", "x-a": "1" },
      cookies: ["a=1; Path=/", "b=2"],
      body: '{"ok":"é"}',
      isBase64Encoded: false,
    })
  })

  it("sends binary content as base64, and explains a response that is too large", async () => {
    const image = http({ id: "image", route: "GET /", run: () => new Response(new Uint8Array([0xff, 0xd8, 0])) })
    expect(await handler(image)(httpEvent("GET", "/"))).toMatchObject({ body: "/9gA", isBase64Encoded: true })
    // Few characters, but three bytes each.
    const wide = http({ id: "wide", route: "GET /", run: () => "語".repeat(2_100_000) })
    expect(await handler(wide)(httpEvent("GET", "/"))).toMatchObject({ statusCode: 500 })
    lines.length = 0
    const large = http({ id: "large", route: "GET /", run: () => "x".repeat(6_100_000) })
    expect(await handler(large)(httpEvent("GET", "/"))).toMatchObject({ statusCode: 500 })
    expect(lines).toMatchObject([{ level: "ERROR", message: expect.stringContaining("The response is 6.1 MB") }])
  })

  it("answers errors itself, and logs those that the caller must not see", async () => {
    const broken = http({
      id: "broken",
      route: "GET /",
      run: () => {
        throw new Error("secret")
      },
    })
    const response = await handler(broken)(httpEvent("GET", "/"))
    expect([response.statusCode, response.body]).toEqual([500, '{"error":{"message":"Internal server error"}}'])
    expect(lines).toMatchObject([
      { level: "ERROR", functionId: "broken", requestId: "r1", message: "secret", data: { error: { name: "Error" } } },
    ])
  })
})

describe("subscriber handler", () => {
  const paid = topic({ id: "paid", schema: z.object({ id: z.string() }) })
  const event = (message: string) => ({
    Records: [{ EventSource: "aws:sns", Sns: { MessageId: "m1", Message: message } }],
  })

  it("gives the message to the function, which can publish and send in turn", async () => {
    const jobs = queue({ id: "jobs", schema: unchecked<{ at: Date }>(), run: () => {} })
    const receipt = subscribe({
      id: "receipt",
      topic: paid,
      run: async ({ id }, ctx) => {
        await ctx.publish(paid, { id: `${id}!` })
        await ctx.send(jobs, { at: new Date(0) }, { delay: "90s" })
        await ctx.send(jobs, { at: new Date(1) })
      },
    })
    await handler(receipt)(event('{"id":"o1"}'))
    expect(calls).toEqual([
      {
        name: "Publish",
        input: { TopicArn: "arn:aws:sns:eu-west-1:123456789012:shop_prod_paid", Message: '{"id":"o1!"}' },
      },
      { name: "GetQueueUrl", input: { QueueName: "shop_prod_jobs" } },
      {
        name: "SendMessage",
        input: {
          QueueUrl: "https://sqs/shop_prod_jobs",
          MessageBody: '{"at":{"$portask":"date","v":"1970-01-01T00:00:00.000Z"}}',
          DelaySeconds: 90,
        },
      },
      { name: "SendMessage", input: expect.not.objectContaining({ DelaySeconds: expect.anything() }) },
    ])
  })

  it("lets Lambda try again unless that is no use", async () => {
    const make = (error: Error) =>
      subscribe({
        id: "receipt",
        topic: paid,
        run: () => {
          throw error
        },
      })
    await expect(handler(make(new Error("down")))(event('{"id":"1"}'))).rejects.toThrow("down")
    const hopeless = make(new NonRetryableError("gone"))
    await handler(hopeless)(event('{"id":"1"}'))
    await handler(hopeless)(event("not json"))
    await handler(hopeless)(event('{"id":1}'))
    expect(lines.map(({ message }) => message)).toEqual([
      "Gave up on this event: gone",
      "Gave up on this event: The message is not valid JSON",
      expect.stringContaining('Invalid message for topic "paid"'),
    ])
    // With a dead letter queue, failing is how the event gets there.
    await expect(handler(hopeless, { deadLetter: true })(event('{"id":"1"}'))).rejects.toThrow("gone")
  })
})

describe("queue handler", () => {
  const record = (messageId: string, body: unknown, attempt = 1) => ({
    messageId,
    receiptHandle: `handle-${messageId}`,
    body: typeof body === "string" ? body : JSON.stringify(body),
    attributes: { ApproximateReceiveCount: String(attempt) },
    eventSourceARN: "arn:aws:sqs:eu-west-1:123456789012:shop_prod_jobs",
  })
  const jobs = queue({
    id: "jobs",
    schema: z.object({ error: z.string().optional() }),
    retry: { maxAttempts: 3, initialDelay: "10s", jitter: false },
    run: ({ error }) => {
      if (error === "hopeless") throw new NonRetryableError(error)
      if (error) throw new Error(error)
    },
  })

  it("handles each message of a batch by itself", async () => {
    const result = await handler(jobs)({
      Records: [
        record("ok", {}),
        record("again", { error: "busy" }, 2),
        record("last", { error: "busy" }, 3),
        record("hopeless", { error: "hopeless" }),
        record("broken", "{"),
      ],
    })
    expect(result).toEqual({ batchItemFailures: [{ itemIdentifier: "again" }] })
    expect(calls.filter(({ name }) => name === "ChangeMessageVisibility").map(({ input }) => input)).toEqual([
      { QueueUrl: "https://sqs/shop_prod_jobs", ReceiptHandle: "handle-again", VisibilityTimeout: 20 },
    ])
    const dead = calls.filter(({ name }) => name === "SendMessage").map(({ input }) => input)
    expect(dead.map(({ QueueUrl }) => QueueUrl)).toEqual(Array(3).fill("https://sqs/shop_prod_jobs-dead"))
    expect(dead.map(({ MessageBody }) => MessageBody).sort()).toEqual(["{", '{"error":"busy"}', '{"error":"hopeless"}'])
    expect(dead.map(({ MessageAttributes }) => MessageAttributes.error.StringValue)).toContain("Error: busy")
  })

  it("keeps a message that it can't put in the dead letter queue", async () => {
    answers.SendMessage = failWith("AccessDenied")
    answers.ChangeMessageVisibility = failWith("AccessDenied")
    const result = await handler(jobs)({
      Records: [record("a", { error: "hopeless" }), record("b", { error: "busy" })],
    })
    expect(result.batchItemFailures).toEqual([{ itemIdentifier: "a" }, { itemIdentifier: "b" }])
  })
})

describe("queue handler and the limits of SQS", () => {
  const failing = (error: Error) =>
    queue({
      id: "jobs",
      schema: unchecked<string>(),
      run: () => {
        throw error
      },
    })
  const event = {
    Records: [
      {
        messageId: "m",
        receiptHandle: "h",
        body: '"x"',
        attributes: { ApproximateReceiveCount: "1" },
        eventSourceARN: "arn:aws:sqs:eu-west-1:123456789012:shop_prod_jobs",
      },
    ],
  }
  const sent = () => calls.filter(({ name }) => name === "SendMessage").map(({ input }) => input)

  it("asks for no longer delay than a message can still be hidden", async () => {
    await handler(failing(new RetryAfterError("later", { retryAfter: "1d" })))(event)
    expect(calls.find(({ name }) => name === "ChangeMessageVisibility")!.input.VisibilityTimeout).toBe(42_000)
  })

  it("leaves out characters that SQS refuses", async () => {
    await handler(failing(new NonRetryableError("\u001b[31mred\u0000 \ud83d ok 👍")))(event)
    expect(sent()[0].MessageAttributes.error.StringValue).toBe("NonRetryableError: [31mred  ok 👍")
  })

  it("sends a message without the error when it doesn't fit with it", async () => {
    answers.SendMessage = (input: any) => {
      if (input.MessageAttributes) throw Object.assign(new Error("too long"), { $fault: "client" })
      return {}
    }
    expect(await handler(failing(new NonRetryableError("no")))(event)).toEqual({ batchItemFailures: [] })
    expect(sent()).toHaveLength(2)
    delete answers.SendMessage
  })
})

describe("fn handler", () => {
  const report = fn({
    id: "report",
    input: z.object({ day: z.string() }),
    schedule: { cron: "0 6 * * *", input: ({ scheduledAt }) => ({ day: scheduledAt.toISOString().slice(0, 10) }) },
    run: ({ day }) => {
      if (day === "2026-01-02") throw new NonRetryableError("closed")
      return { day }
    },
  })

  it("answers calls, takes test events as input and gives a schedule its input", async () => {
    const handle = handler(report)
    expect(await handle({ portask: 1, input: { day: "x" } })).toEqual({ day: "x" })
    expect(await handle({ day: "y" })).toEqual({ day: "y" })
    await expect(handle({ portask: 1, input: { day: "2026-01-02" } })).rejects.toThrow("closed")
    await handle({ portask: 1, scheduledAt: "2026-01-01T06:00:00Z" })
    // Nobody waits for a scheduled call, so an error that a retry can't fix is only logged.
    await handle({ portask: 1, scheduledAt: "2026-01-02T06:00:00Z" })
    expect(lines).toMatchObject([{ message: "Gave up on this event: closed" }])
  })

  it("reads the events of AWS services", async () => {
    const seen: any[] = []
    const run = (event: unknown) => void seen.push(event)
    const time = "2026-01-01T00:00:00Z"
    await handler(fn({ id: "a", on: s3({ bucket: "photos" }), run }))({
      time,
      "detail-type": "Object Created",
      detail: { bucket: { name: "photos" }, object: { key: "a b.jpg", size: 3, etag: "e" }, reason: "PutObject" },
    })
    await handler(fn({ id: "b", on: eventBridge({ pattern: { source: ["x"] } }), run }))({ source: "x", detail: 1 })
    await handler(fn({ id: "c", on: sns({ topicArn: "arn:aws:sns:eu-west-1:1:t" }), run }))({
      Records: [
        {
          Sns: {
            MessageId: "m",
            Message: "hi",
            Subject: null,
            MessageAttributes: { k: { Value: "v" } },
            Timestamp: time,
          },
        },
      ],
    })
    expect(seen).toEqual([
      { type: "created", bucket: "photos", key: "a b.jpg", size: 3, etag: "e", time: new Date(time) },
      { source: "x", detail: 1 },
      { messageId: "m", message: "hi", attributes: { k: "v" }, time: new Date(time) },
    ])
  })

  it("reports the messages of another queue one by one", async () => {
    const queueArn = "arn:aws:sqs:eu-west-1:1:legacy"
    const seen: string[] = []
    const legacy = fn({
      id: "legacy",
      on: sqs({ queueArn }),
      run: async ({ body, attempt }) => {
        seen.push(`${body} starts`)
        if (body === "bad") throw new Error(`no ${attempt}`)
        await new Promise((resolve) => setImmediate(resolve))
        seen.push(`${body} ends`)
      },
    })
    const record = (messageId: string, body: string) => ({
      messageId,
      body,
      attributes: { ApproximateReceiveCount: "2" },
      messageAttributes: {},
      eventSourceARN: queueArn,
    })
    const Records = [record("1", "good"), record("2", "bad"), record("3", "good")]
    expect(await handler(legacy)({ Records })).toEqual({ batchItemFailures: [{ itemIdentifier: "2" }] })
    expect(lines).toMatchObject([{ requestId: "2", message: "no 2" }])
    expect(seen).toEqual(["good starts", "good ends", "bad starts", "good starts", "good ends"])

    // Those after a failed message have to wait, or they would overtake it.
    seen.length = 0
    const inOrder = Records.map((item) => ({ ...item, eventSourceARN: `${queueArn}.fifo` }))
    expect(await handler(legacy)({ Records: inOrder })).toEqual({
      batchItemFailures: [{ itemIdentifier: "2" }, { itemIdentifier: "3" }],
    })
    expect(seen).toEqual(["good starts", "good ends", "bad starts"])
  })

  it("checks the options of its triggers", () => {
    expect(() => sns({ topicArn: "alarms" })).toThrow("topicArn must be an ARN")
    expect(() => sqs({ queueArn: "arn:aws:sqs:eu-west-1:1:q", batchSize: 11 })).toThrow("batchSize")
    expect(() => eventBridge({ pattern: {} })).toThrow("pattern")
    const pattern = (options: object) => (s3({ bucket: "b", ...options }).source as any).pattern.detail.object
    expect(pattern({})).toBeUndefined()
    expect(pattern({ prefix: "a*" })).toEqual({ key: [{ prefix: "a*" }] })
    expect(pattern({ prefix: "a*", suffix: ".jpg" })).toEqual({ key: [{ wildcard: "a\\**.jpg" }] })
  })
})

describe("client", () => {
  const add = fn({ id: "add", input: unchecked<{ a: number }>(), run: ({ a }) => a + 1 })
  const connect = () => createClient(aws({ ...target, region: "eu-west-1", lambda: client, sns: client, sqs: client }))

  it("calls a function and brings back its result or error", async () => {
    answers.Invoke = () => ({ Payload: Buffer.from("3") })
    expect(await connect().call(add, { a: 2 })).toBe(3)
    expect(calls[0]!.input).toMatchObject({ FunctionName: "shop_prod_add", Qualifier: "live" })
    expect(calls[0]!.input.InvocationType).toBeUndefined()
    const failure = { errorType: "NonRetryableError", errorMessage: "no", trace: ["NonRetryableError: no", "    at x"] }
    answers.Invoke = () => ({ FunctionError: "Unhandled", Payload: Buffer.from(JSON.stringify(failure)) })
    await expect(connect().call(add, { a: 2 })).rejects.toThrow(NonRetryableError)
    answers.Invoke = failWith("ResourceNotFoundException")
    await expect(connect().call(add, { a: 2 })).rejects.toThrow('Function "add" is not deployed to shop/prod')
  })

  it("says when a queue isn't deployed", async () => {
    answers.GetQueueUrl = failWith("QueueDoesNotExist")
    const jobs = queue({ id: "jobs", schema: unchecked<string>(), run: () => {} })
    await expect(connect().send(jobs, "a")).rejects.toThrow(NotFoundError)
    delete answers.GetQueueUrl
  })
})
