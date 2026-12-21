import { fn, http, queue, subscribe, topic, unchecked } from "portask"
import { eventBridge, s3, sns, sqs } from "../../src/events.ts"

export const paid = topic({ id: "paid", schema: unchecked<{ id: string }>() })
export const getOrder = http({
  id: "get-order",
  route: "GET /orders/{id}",
  run: ({ params, query }) => ({ ...params, ...query }),
})
export const getOrderRenamed = http({ id: "get-order", route: "GET /orders/{order}", run: ({ params }) => params })
export const getOrderMoved = http({ id: "get-order", route: "GET /v2/orders/{id}", run: ({ params }) => params })
export const broken = http({
  id: "broken",
  route: "GET /broken",
  run: () => {
    throw new Error("broken")
  },
})
export const rest = http({ id: "rest", route: "*", run: () => new Response("?", { status: 404 }) })
export const receipt = subscribe({ id: "receipt", topic: paid, run: () => {} })
export const jobs = queue({
  id: "jobs",
  schema: unchecked<{ id: string }>(),
  concurrency: 5,
  retry: { maxAttempts: 3 },
  run: () => {},
})
export const jobsFaster = queue({
  id: "jobs",
  schema: unchecked<{ id: string }>(),
  batchSize: 1,
  retry: { maxAttempts: 8 },
  run: () => {},
})
export const jobsShorter = queue({
  id: "jobs",
  schema: unchecked<{ id: string }>(),
  platform: { aws: { timeout: 10 } },
  retry: false,
  run: () => {},
})
export const upload = fn({ id: "upload", on: s3({ bucket: "photos", prefix: "in/", suffix: ".jpg" }), run: () => {} })
export const uploadElsewhere = fn({
  id: "upload",
  on: eventBridge({ bus: "orders", pattern: { source: ["shop"] } }),
  run: () => {},
})
export const alarm = fn({
  id: "alarm",
  on: sns({ topicArn: "arn:aws:sns:eu-west-1:123456789012:alarms" }),
  run: () => {},
})
export const legacy = fn({
  id: "legacy",
  on: sqs({ queueArn: "arn:aws:sqs:eu-west-1:123456789012:legacy", batchSize: 5 }),
  run: () => {},
})
export const report = fn({ id: "report", schedule: { cron: "0 6 * * *" }, run: () => "done" })
