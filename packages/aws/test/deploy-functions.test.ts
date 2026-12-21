import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { unzipSync } from "fflate"
import { type AnyFunction, http, queue, subscribe, topic, unchecked } from "portask"
import { beforeEach, describe, expect, it } from "vitest"
import { type DeployOptions, planDeploy, planDestroy } from "../src/deploy/index.ts"
import { sns } from "../src/events.ts"
import { FakeAws } from "./fake-aws.ts"
import * as fixtures from "./fixtures/functions.ts"
import { hello } from "./fixtures/tasks.ts"

const target = { app: "shop", stage: "prod" }
const file = path.join(import.meta.dirname, "fixtures/functions.ts")
const byName: { [K in keyof typeof fixtures]: (typeof fixtures)[K] } = { ...fixtures }
const pick = (...names: (keyof typeof fixtures)[]) =>
  names.map((exportName) => ({ file, exportName, fn: byName[exportName] as AnyFunction }))
const all = ["getOrder", "rest", "receipt", "jobs", "upload", "alarm", "legacy", "report"] as const
const topics = [fixtures.paid]

let cloud: FakeAws
const plan = (options: Partial<DeployOptions>) =>
  planDeploy(
    { target, root: path.dirname(import.meta.dirname), topics, clients: cloud.clients, ...options },
    async () => {},
  )
const deploy = async (options: Partial<DeployOptions>) => {
  const next = await plan(options)
  await next.apply()
  return next
}
const summary = (changes: { action: string; kind: string; name: string }[]) =>
  changes.filter(({ action }) => action !== "keep").map(({ action, kind, name }) => `${action} ${kind} ${name}`)
const arn = (name: string) => `arn:aws:lambda:eu-west-1:123456789012:function:shop_prod_${name}:live`
const api = () => [...cloud.apis.values()][0]!
/** Which function each route reaches. */
const routes = () =>
  Object.fromEntries(
    api().routes.map(({ RouteKey, Target }) => {
      const { IntegrationUri } = api().integrations.find((item) => Target === `integrations/${item.IntegrationId}`)
      return [RouteKey, /function:shop_prod_(.+):live\/invocations$/.exec(IntegrationUri)![1]]
    }),
  )

beforeEach(() => {
  cloud = new FakeAws()
})

describe("deploying functions", () => {
  it("creates everything that calls them, in an order that works", async () => {
    const next = await plan({ functions: pick(...all) })
    expect(next.url).toBeUndefined()
    await next.apply()
    const { changes } = next
    expect(summary(changes)).toEqual([
      "create role shop_prod_eu-west-1",
      "create topic shop_prod_paid",
      "create queue shop_prod_jobs",
      "create api shop_prod",
      ...all.map((name) => `create function shop_prod_${byName[name].id}`),
      "create schedule report",
      "create subscription shop_prod_paid to receipt",
      "create subscription alarms to alarm",
      "create queue trigger shop_prod_jobs",
      "create queue trigger legacy",
      "create rule shop_prod_upload",
      "create route GET /orders/{id}",
      "create route $default",
    ])
    expect(next.url).toBe("https://api1.execute-api.eu-west-1.amazonaws.com")

    const { latest, alias } = cloud.functions.get("shop_prod_get-order")!
    expect(alias).toBe("1")
    expect(latest).toMatchObject({
      Timeout: 30,
      MemorySize: 512,
      Description: expect.stringMatching(/^portask function/),
    })
    expect(latest.DurableConfig).toBeUndefined()
    expect(cloud.functions.get("shop_prod_jobs")!.latest.Timeout).toBe(60)

    expect(routes()).toEqual({ "GET /orders/{id}": "get-order", $default: "rest" })
    expect(api()).toMatchObject({ stage: true, integrations: [{ PayloadFormatVersion: "2.0" }, {}] })
    expect([...cloud.permissions.get("shop_prod_get-order")!.values()]).toEqual([
      `apigateway.amazonaws.com arn:aws:execute-api:eu-west-1:123456789012:${api().api.ApiId}/*`,
    ])

    expect([...cloud.subscriptions.values()].map(({ TopicArn, Endpoint }) => [TopicArn, Endpoint])).toEqual([
      ["arn:aws:sns:eu-west-1:123456789012:shop_prod_paid", arn("receipt")],
      ["arn:aws:sns:eu-west-1:123456789012:alarms", arn("alarm")],
    ])
    expect(cloud.queues.get("shop_prod_jobs")!.attributes).toMatchObject({
      VisibilityTimeout: "360",
      RedrivePolicy: expect.stringContaining('"maxReceiveCount":"3"'),
    })
    expect(cloud.queues.has("shop_prod_jobs-dead")).toBe(true)
    expect([...cloud.mappings.values()]).toMatchObject([
      {
        FunctionArn: arn("jobs"),
        BatchSize: 10,
        ScalingConfig: { MaximumConcurrency: 5 },
        FunctionResponseTypes: ["ReportBatchItemFailures"],
      },
      { FunctionArn: arn("legacy"), BatchSize: 5, ScalingConfig: {} },
    ])
    const [rule] = [...cloud.rules.values()]
    expect(rule).toMatchObject({ EventBusName: "default", targets: [{ Arn: arn("upload") }] })
    expect(JSON.parse(rule!.EventPattern)).toEqual({
      source: ["aws.s3"],
      "detail-type": ["Object Created"],
      detail: { bucket: { name: ["photos"] }, object: { key: [{ wildcard: "in/*.jpg" }] } },
    })
  })

  it("uploads a bundle that runs by itself", async () => {
    await deploy({ functions: pick("getOrder") })
    const files = unzipSync(cloud.functions.get("shop_prod_get-order")!.latest.zip)
    const folder = await mkdtemp(path.join(tmpdir(), "portask-bundle-"))
    try {
      for (const [name, content] of Object.entries(files)) await writeFile(path.join(folder, name), content)
      const event = {
        rawPath: "/orders/7",
        rawQueryString: "a=1",
        pathParameters: { id: "7" },
        headers: {},
        requestContext: { domainName: "api.example", http: { method: "GET" } },
        isBase64Encoded: false,
      }
      const { stdout } = await promisify(execFile)(process.execPath, [
        path.join(import.meta.dirname, "fixtures/run-function.mjs"),
        pathToFileURL(path.join(folder, "index.mjs")).href,
        JSON.stringify(event),
      ])
      expect(JSON.parse(stdout)).toMatchObject({ statusCode: 200, body: '{"id":"7","a":"1"}' })
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  it("gives the role what the project needs and nothing more", async () => {
    const statements = () => {
      const { policy } = cloud.roles.get("shop_prod_eu-west-1")!
      return JSON.parse(decodeURIComponent(policy)).Statement as { Action: string[]; Resource: unknown }[]
    }
    await deploy({ topics: [], functions: pick("getOrder") })
    expect(statements()).toHaveLength(2)
    await deploy({ functions: pick("getOrder", "jobs", "legacy") })
    const added = statements().slice(2)
    expect(added.map(({ Resource }) => Resource)).toEqual([
      "arn:aws:sns:eu-west-1:123456789012:shop_prod_*",
      "arn:aws:sqs:eu-west-1:123456789012:shop_prod_*",
      ["arn:aws:sqs:eu-west-1:123456789012:legacy"],
    ])
    expect(added[2]!.Action).not.toContain("sqs:SendMessage")
  })

  it("changes nothing when nothing changed, and knows the address", async () => {
    await deploy({ functions: pick(...all) })
    cloud.writes = []
    const second = await deploy({ functions: pick(...all) })
    expect(summary(second.changes)).toEqual([])
    expect(cloud.writes).toEqual([])
    expect(second.url).toBe(api().api.ApiEndpoint)
  })

  it("reuses a route when only its parameter's name changed, and replaces it when the path did", async () => {
    await deploy({ functions: pick("getOrder") })
    const [{ RouteId }] = api().routes as [{ RouteId: string }]
    const renamed = await deploy({ functions: pick("getOrderRenamed") })
    expect(summary(renamed.changes)).toContain("update route GET /orders/{order}")
    expect(api().routes).toMatchObject([{ RouteId, RouteKey: "GET /orders/{order}" }])

    const moved = await deploy({ functions: pick("getOrderMoved") })
    expect(summary(moved.changes).slice(-2)).toEqual([
      "create route GET /v2/orders/{id}",
      "delete route GET /orders/{order}",
    ])
    expect(routes()).toEqual({ "GET /v2/orders/{id}": "get-order" })
    expect(api().integrations).toHaveLength(1)
  })

  it("leaves routes alone that someone added by hand", async () => {
    await deploy({ functions: pick("getOrder", "rest") })
    api().integrations.push({ IntegrationId: "theirs", IntegrationUri: "https://example.com" })
    api().routes.push({ RouteId: "x", RouteKey: "GET /theirs", Target: "integrations/theirs" })
    await deploy({ functions: pick("getOrder"), prune: true })
    expect(api().routes.map(({ RouteKey }) => RouteKey)).toEqual(["GET /orders/{id}", "GET /theirs"])
    expect(api().integrations).toHaveLength(2)
  })

  it("sets up CORS, changes it and takes it away", async () => {
    const functions = pick("getOrder")
    await deploy({ functions, http: { cors: { origins: ["https://a.example"], headers: ["X-Shop"] } } })
    expect(api().api.CorsConfiguration).toMatchObject({
      AllowOrigins: ["https://a.example"],
      AllowHeaders: ["content-type", "authorization", "x-shop"],
    })
    const same = await plan({ functions, http: { cors: { origins: ["https://a.example"], headers: ["x-shop"] } } })
    expect(summary(same.changes)).toEqual([])
    const next = await deploy({ functions, http: { cors: { origins: ["*"] } } })
    expect(summary(next.changes)).toEqual(["update api shop_prod"])
    await deploy({ functions })
    expect(api().api.CorsConfiguration).toBeUndefined()
  })

  it("updates queues and their triggers", async () => {
    await deploy({ functions: pick("jobs") })
    const { changes } = await deploy({ functions: pick("jobsFaster") })
    expect(summary(changes)).toEqual([
      "update queue shop_prod_jobs",
      "update function shop_prod_jobs",
      "update queue trigger shop_prod_jobs",
    ])
    expect([...cloud.mappings.values()]).toMatchObject([{ BatchSize: 1, ScalingConfig: {} }])
    expect(cloud.queues.get("shop_prod_jobs")!.attributes.RedrivePolicy).toContain('"maxReceiveCount":"5"')
  })

  it("moves a rule to another bus, and takes its permission along", async () => {
    await deploy({ functions: pick("upload") })
    const { changes } = await deploy({ functions: pick("uploadElsewhere") })
    expect(summary(changes).slice(1)).toEqual(["create rule shop_prod_upload", "delete rule shop_prod_upload"])
    expect([...cloud.rules.keys()]).toEqual(["arn:aws:events:eu-west-1:123456789012:rule/orders/shop_prod_upload"])
    expect([...cloud.permissions.get("shop_prod_upload")!.values()]).toEqual([
      "events.amazonaws.com arn:aws:events:eu-west-1:123456789012:rule/orders/shop_prod_upload",
    ])
  })

  it("stops calling functions that left the project, and deletes them only when asked", async () => {
    await deploy({ functions: pick(...all) })
    const next = await deploy({ topics: [], functions: pick("report") })
    expect(summary(next.changes)).toEqual([
      "update role shop_prod_eu-west-1",
      "delete subscription shop_prod_paid to receipt",
      "delete subscription alarms to alarm",
      "delete queue trigger legacy",
      "delete rule shop_prod_upload",
      "delete route GET /orders/{id}",
      "delete route $default",
    ])
    expect(next.orphans).toEqual([
      ...all.filter((name) => name !== "report").map((name) => `shop_prod_${byName[name].id}`),
      "shop_prod_paid",
      "shop_prod_jobs-dead",
      "the API shop_prod",
    ])
    // What is still in the queue gets done.
    expect([...cloud.mappings.values()]).toMatchObject([{ FunctionArn: arn("jobs") }])

    await deploy({ topics: [], functions: pick("report"), prune: true })
    expect([...cloud.functions.keys()]).toEqual(["shop_prod_report"])
    expect([cloud.mappings, cloud.topics, cloud.queues, cloud.apis].map(({ size }) => size)).toEqual([0, 0, 0, 0])
  })

  it("connects a function again after someone deleted it", async () => {
    await deploy({ functions: pick("receipt", "getOrder") })
    for (const name of ["shop_prod_receipt", "shop_prod_get-order"]) {
      cloud.functions.delete(name)
      cloud.permissions.delete(name)
    }
    await deploy({ functions: pick("receipt", "getOrder") })
    expect(cloud.permissions.get("shop_prod_receipt")!.size).toBe(1)
    expect(cloud.permissions.get("shop_prod_get-order")!.size).toBe(1)
    expect(api().routes).toHaveLength(1)
  })

  it.each([
    ["CreateStage", pick("getOrder")],
    ["CreateRoute", pick("getOrder")],
    ["CreateQueue", pick("jobs")],
    ["Subscribe", pick("receipt")],
    ["PutTargets", pick("upload")],
    ["AddPermission", pick("receipt", "getOrder")],
  ])("continues a deploy that stopped at %s", async (command, functions) => {
    const works = cloud.handlers[command]!
    cloud.handlers[command] = () => {
      throw new Error("connection lost")
    }
    await expect(deploy({ functions })).rejects.toThrow("connection lost")
    cloud.handlers[command] = works
    await deploy({ functions })
    expect(summary((await plan({ functions })).changes)).toEqual([])
    expect(cloud.apis.size).toBeLessThanOrEqual(1)
    expect(cloud.subscriptions.size).toBeLessThanOrEqual(1)
  })

  it("waits when a queue's name was used a moment ago", async () => {
    let refusals = 2
    const { CreateQueue } = cloud.handlers
    cloud.handlers.CreateQueue = (input) => {
      if (refusals-- > 0) throw Object.assign(new Error("wait"), { name: "QueueDeletedRecently" })
      return CreateQueue!(input)
    }
    await deploy({ functions: pick("jobs") })
    expect(cloud.queues.size).toBe(2)
  })

  it("needs no access to other services for a project of only tasks", async () => {
    for (const name of ["GetApis", "ListTopics", "ListSubscriptions", "ListQueues", "ListEventBuses"])
      cloud.denied.add(name)
    cloud.denied.add("ListEventSourceMappings")
    const tasks = [{ file: path.join(import.meta.dirname, "fixtures/tasks.ts"), exportName: "hello", task: hello }]
    await deploy({ topics: [], tasks })
    expect([...cloud.functions.keys()]).toEqual(["shop_prod_hello"])
    await expect(plan({ topics: [], functions: pick("getOrder") })).rejects.toThrow("AccessDenied")
  })

  it("refuses what can't work before changing anything", async () => {
    const text = unchecked<string>()
    const make = (fn: AnyFunction) => ({ functions: [{ file, exportName: "getOrder", fn }], topics: [] })
    const run = () => {}
    await expect(
      plan(make(http({ id: "slow", route: "GET /", platform: { aws: { timeout: 60 } }, run }))),
    ).rejects.toThrow("from 1 to 30, got 60")
    const own = "arn:aws:sns:eu-west-1:123456789012:shop_prod_paid"
    const { fn } = await import("portask")
    await expect(plan(make(fn({ id: "a", on: sns({ topicArn: own }), run })))).rejects.toThrow("topic and subscribe")
    const far = "arn:aws:sns:us-east-1:123456789012:alarms"
    await expect(plan(make(fn({ id: "a", on: sns({ topicArn: far }), run })))).rejects.toThrow("same region")
    const queues = ["jobs", "jobs-dead"].map((id) => ({
      file,
      exportName: "jobs",
      fn: queue({ id, schema: text, run }) as AnyFunction,
    }))
    await expect(plan({ functions: queues })).rejects.toThrow("dead letter queue of")

    cloud.topics.set("arn:aws:sns:eu-west-1:123456789012:shop_prod_theirs", {})
    const theirs = topic({ id: "theirs", schema: text })
    await expect(plan({ ...make(subscribe({ id: "s", topic: theirs, run })), topics: [theirs] })).rejects.toThrow(
      "was not made by portask",
    )
    expect(cloud.writes).toEqual([])
  })

  it("doesn't turn a task into a function, because AWS can't", async () => {
    const tasks = [{ file: path.join(import.meta.dirname, "fixtures/tasks.ts"), exportName: "hello", task: hello }]
    await deploy({ tasks, topics: [] })
    const fn = http({ id: "hello", route: "GET /", run: () => {} })
    await expect(plan({ functions: [{ file, exportName: "getOrder", fn }] })).rejects.toThrow(
      "is durable, and AWS only",
    )
  })

  it("destroys all of it, and nothing else", async () => {
    await deploy({ functions: pick(...all) })
    cloud.topics.set("arn:aws:sns:eu-west-1:123456789012:other", {})
    cloud.queues.set("other", { attributes: {}, tags: {} })
    const { changes, apply } = await planDestroy({ target, clients: cloud.clients }, async () => {})
    expect(changes.every(({ action }) => action === "delete")).toBe(true)
    await apply()
    const { functions, roles, groups, mappings, rules, apis, subscriptions } = cloud
    for (const left of [functions, roles, groups, mappings, rules, apis, subscriptions]) expect(left.size).toBe(0)
    expect([...cloud.topics.keys(), ...cloud.queues.keys()]).toEqual([
      "arn:aws:sns:eu-west-1:123456789012:other",
      "other",
    ])
  })
})
