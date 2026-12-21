import path from "node:path"
import { beforeEach, describe, expect, it } from "vitest"
import { planDeploy, planDestroy } from "../src/deploy/index.ts"
import { api, arn, cloud, deploy, newAccount, pick, plan, summary, target } from "./deploying.ts"

beforeEach(newAccount)

describe("deploying functions to an account that has its own ways", () => {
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

  it("repairs a permission that a stopped deploy didn't get to", async () => {
    const functions = pick("receipt", "getOrder", "upload")
    await deploy({ functions })
    // As after a deploy that made the functions again, but stopped before it connected them.
    cloud.permissions.clear()
    const { changes } = await deploy({ functions })
    expect(summary(changes)).toEqual([
      "update subscription shop_prod_paid to receipt",
      "update rule shop_prod_upload",
      "update route GET /orders/{id}",
    ])
    for (const name of ["receipt", "get-order", "upload"]) {
      expect(cloud.permissions.get(`shop_prod_${name}`)!.size).toBe(1)
    }
    expect([cloud.subscriptions.size, api().integrations.length]).toEqual([1, 1])
  })

  it("leaves triggers alone that someone made by hand", async () => {
    const functions = pick("report", "receipt", "legacy")
    await deploy({ functions })
    const stream = "arn:aws:kinesis:eu-west-1:123456789012:stream/clicks"
    cloud.addMapping({ UUID: "theirs", FunctionArn: arn("report"), EventSourceArn: stream })
    const TopicArn = "arn:aws:sns:eu-west-1:123456789012:news"
    cloud.subscriptions.set("theirs", { TopicArn, Protocol: "lambda", Endpoint: arn("report") })
    expect(summary((await deploy({ functions })).changes)).toEqual([])
    await deploy({ functions: pick("report"), topics: [], prune: true })
    expect([...cloud.mappings.keys(), ...cloud.subscriptions.keys()]).toEqual(["theirs", "theirs"])
  })

  it("removes a subscription to its own topic whose function someone deleted", async () => {
    await deploy({ functions: pick("receipt", "report") })
    cloud.functions.delete("shop_prod_receipt")
    cloud.permissions.delete("shop_prod_receipt")
    await deploy({ functions: pick("report") })
    expect(cloud.subscriptions.size).toBe(0)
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
    expect([...cloud.queues.keys()]).toEqual(["legacy", "shop_prod_jobs-dead", "shop_prod_jobs"])
  })

  it("doesn't mistake a queue that is being deleted for one that stays", async () => {
    const functions = pick("jobs")
    await deploy({ functions })
    const { DeleteQueue } = cloud.handlers
    // For up to a minute, a deleted queue may answer as if nothing had happened.
    cloud.handlers.DeleteQueue = () => {}
    await (await planDestroy({ target, clients: cloud.clients }, async () => {})).apply()
    expect(cloud.queues.size).toBe(3)

    const waits: number[] = []
    const next = await planDeploy(
      { target, root: path.dirname(import.meta.dirname), functions, clients: cloud.clients },
      async (ms) => {
        if (ms < 30_000) return
        waits.push(ms)
        for (const [name, { tags }] of cloud.queues) if (tags["portask:deleted"]) DeleteQueue!({ QueueUrl: name })
      },
    )
    expect(summary(next.changes)).toContain("create queue shop_prod_jobs")
    await next.apply()
    expect(waits[0]).toBeGreaterThan(60_000)
    expect(cloud.queues.size).toBe(3)
    expect(cloud.queues.get("shop_prod_jobs")!.tags["portask:deleted"]).toBeUndefined()
  })

  it("finds queues that are too new to be listed", async () => {
    const functions = pick("jobs")
    await deploy({ functions })
    cloud.handlers.ListQueues = () => ({})
    expect(summary((await plan({ functions })).changes)).toEqual([])
    await (await planDestroy({ target, clients: cloud.clients }, async () => {})).apply()
    expect([...cloud.queues.keys()]).toEqual(["legacy"])
  })

  it("shortens a queue's visibility timeout only once the slower version is gone", async () => {
    await deploy({ functions: pick("jobs") })
    cloud.writes = []
    const { changes } = await deploy({ functions: pick("jobsShorter") })
    expect(summary(changes)).toEqual([
      "update function shop_prod_jobs",
      "update queue shop_prod_jobs",
      "update queue trigger shop_prod_jobs",
    ])
    expect(cloud.writes.indexOf("SetQueueAttributes")).toBeGreaterThan(cloud.writes.indexOf("UpdateAlias"))
    expect(cloud.queues.get("shop_prod_jobs")!.attributes).toMatchObject({
      VisibilityTimeout: "60",
      // Without retries, not even a delivery that failed for lack of room is repeated.
      RedrivePolicy: expect.stringContaining('"maxReceiveCount":"1"'),
    })
  })

  it.each([
    ["CreateEventSourceMapping", "ResourceConflictException", "The event source mapping already exists", "legacy"],
    ["CreateEventSourceMapping", "InvalidParameterValueException", "Queue visibility timeout: 30 seconds", "legacy"],
    ["CreateQueue", "InvalidParameterValue", "Reason: Dead letter target does not exist.", "jobs"],
    ["AddPermission", "ResourceConflictException", "Another operation is in progress", "receipt"],
    ["CreateRoute", "ConflictException", "Another deployment is in progress", "getOrder"],
  ] as const)("waits for AWS when %s fails with %s", async (command, name, message, fixture) => {
    const works = cloud.handlers[command]!
    let refusals = 2
    cloud.handlers[command] = (input) => {
      if (refusals-- > 0) throw Object.assign(new Error(message), { name })
      return works(input)
    }
    const functions = pick(fixture)
    await deploy({ functions })
    expect(refusals).toBeLessThan(0)
    expect(summary((await plan({ functions })).changes)).toEqual([])
  })

  it("says at once that a route is taken", async () => {
    await deploy({ functions: pick("getOrder") })
    api().integrations.push({ IntegrationId: "theirs", IntegrationUri: "https://example.com" })
    api().routes.push({ RouteId: "x", RouteKey: "$default", Target: "integrations/theirs" })
    cloud.writes = []
    await expect(deploy({ functions: pick("getOrder", "rest") })).rejects.toThrow("already exists")
    expect(cloud.writes.filter((name) => name === "CreateRoute")).toHaveLength(1)
  })

  it("checks a queue that it doesn't manage before changing anything", async () => {
    cloud.queues.set("legacy", { attributes: { VisibilityTimeout: "30" }, tags: {} })
    await expect(plan({ functions: pick("legacy") })).rejects.toThrow(
      "visibility timeout is 30 seconds, but may take 60. Set the queue's to at least 60, better 360",
    )
    cloud.queues.delete("legacy")
    await expect(plan({ functions: pick("legacy") })).rejects.toThrow("the SQS queue legacy, which doesn't exist")
    // Lambda checks it when a deploy may not look.
    cloud.denied.add("GetQueueUrl")
    await expect(plan({ functions: pick("legacy") })).resolves.toBeDefined()
  })

  it("ignores empty CORS settings that API Gateway adds", async () => {
    const options = { functions: pick("getOrder"), http: { cors: { origins: ["https://a.example"] } } }
    await deploy(options)
    api().api.CorsConfiguration.ExposeHeaders = []
    expect(summary((await plan(options)).changes)).toEqual([])
  })
})
