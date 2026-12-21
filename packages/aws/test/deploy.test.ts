import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { unzipSync } from "fflate"
import { type AnyTask, task } from "portask"
import { beforeEach, describe, expect, it } from "vitest"
import { toAwsCron } from "../src/deploy/cron.ts"
import { type DeployOptions, planDeploy, planDestroy } from "../src/deploy/index.ts"
import { FakeAws } from "./fake-aws.ts"
import { hello, helloEdited, nightly } from "./fixtures/tasks.ts"

const target = { app: "shop", stage: "prod" }
const file = path.join(import.meta.dirname, "fixtures/tasks.ts")
const from = (exportName: string, task: AnyTask) => ({ file, exportName, task })
const both = [from("hello", hello), from("nightly", nightly)]

let cloud: FakeAws
const plan = (tasks: NonNullable<DeployOptions["tasks"]>, options: Partial<DeployOptions> = {}) =>
  planDeploy(
    { target, root: path.dirname(import.meta.dirname), tasks, clients: cloud.clients, ...options },
    async () => {},
  )
const deploy = async (...args: Parameters<typeof plan>) => (await plan(...args)).apply()
const destroyPlan = () => planDestroy({ target, clients: cloud.clients }, async () => {})
const summary = (changes: { action: string; kind: string; name: string }[]) =>
  changes.map(({ action, kind, name }) => `${action} ${kind} ${name}`)

beforeEach(() => {
  cloud = new FakeAws()
})

describe("deploy", () => {
  it("plans without changing anything", async () => {
    const { changes, location } = await plan(both)
    expect(summary(changes)).toEqual([
      "create role shop_prod_eu-west-1",
      "create task shop_prod_hello",
      "create task shop_prod_nightly",
      "create schedule nightly",
    ])
    expect(location).toEqual({ account: "123456789012", region: "eu-west-1", partition: "aws" })
    expect(cloud.writes).toEqual([])
  })

  it("creates durable functions behind an alias, and their schedules", async () => {
    await deploy(both, { environment: { API_KEY: "k" }, defaults: { memory: 256 } })
    const { latest, alias, versions } = cloud.functions.get("shop_prod_hello")!
    expect(latest).toMatchObject({
      Runtime: "nodejs24.x",
      MemorySize: 256,
      Role: "arn:aws:iam::123456789012:role/shop_prod_eu-west-1",
      DurableConfig: { ExecutionTimeout: 30 * 86_400, RetentionPeriodInDays: 14 },
      Environment: { Variables: { API_KEY: "k", NODE_OPTIONS: "--enable-source-maps" } },
    })
    expect(alias).toBe("1")
    expect(versions).toHaveLength(1)
    expect(cloud.groups.get("shop_prod")!.get("nightly")).toMatchObject({
      ScheduleExpression: "cron(0 2 ? * MON,TUE,WED,THU,FRI *)",
      ScheduleExpressionTimezone: "Europe/Berlin",
      Target: { Arn: "arn:aws:lambda:eu-west-1:123456789012:function:shop_prod_nightly:live" },
    })
  })

  it("changes nothing when nothing changed", async () => {
    await deploy(both)
    cloud.writes = []
    const second = await plan(both)
    expect(new Set(second.changes.map(({ action }) => action))).toEqual(new Set(["keep"]))
    await second.apply()
    expect(cloud.writes).toEqual([])
  })

  it("publishes a new version only for the task that changed", async () => {
    await deploy(both)
    const next = await plan([from("helloEdited", helloEdited), both[1]!])
    expect(summary(next.changes).filter((line) => !line.startsWith("keep"))).toEqual(["update task shop_prod_hello"])
    await next.apply()
    expect(cloud.functions.get("shop_prod_hello")).toMatchObject({ alias: "2" })
    expect(cloud.functions.get("shop_prod_nightly")).toMatchObject({ alias: "1" })
  })

  it("redeploys when only a setting changed", async () => {
    await deploy(both)
    const { changes } = await plan(both, { defaults: { memory: 1024 } })
    expect(summary(changes)).toContain("update task shop_prod_hello")
  })

  it("finishes a deploy that stopped before the new version went live", async () => {
    await deploy(both)
    const publish = cloud.handlers.PublishVersion!
    cloud.handlers.PublishVersion = () => {
      throw new Error("connection lost")
    }
    const edited = [from("helloEdited", helloEdited), both[1]!]
    await expect(deploy(edited)).rejects.toThrow("connection lost")
    cloud.handlers.PublishVersion = publish
    await deploy(edited)
    expect(cloud.functions.get("shop_prod_hello")).toMatchObject({ alias: "2" })
  })

  it("notices when another deploy gets in between, and leaves the live version alone", async () => {
    await deploy([both[0]!])
    const { UpdateFunctionConfiguration } = cloud.handlers
    cloud.handlers.UpdateFunctionConfiguration = (input) => {
      UpdateFunctionConfiguration!(input)
      // The other deploy uploads its code after this one's code and before this one is published.
      cloud.handlers.UpdateFunctionCode!({ FunctionName: input.FunctionName, ZipFile: new Uint8Array([1]) })
    }
    const edited = [from("helloEdited", helloEdited)]
    await expect(deploy(edited)).rejects.toThrow("Another deploy changed it at the same time")
    expect(cloud.functions.get("shop_prod_hello")).toMatchObject({ alias: "1" })
    cloud.handlers.UpdateFunctionConfiguration = UpdateFunctionConfiguration!
    await deploy(edited)
    expect(cloud.functions.get("shop_prod_hello")!.alias).not.toBe("1")
  })

  it("recovers from an update that Lambda could not finish", async () => {
    await deploy([both[0]!])
    Object.assign(cloud.functions.get("shop_prod_hello")!.latest, { LastUpdateStatus: "Failed" })
    await deploy([from("helloEdited", helloEdited)])
    expect(cloud.functions.get("shop_prod_hello")).toMatchObject({ alias: "2" })
  })

  it("replaces a function that Lambda never managed to create", async () => {
    await deploy([both[0]!])
    const broken = cloud.functions.get("shop_prod_hello")!
    broken.latest.State = "Failed"
    delete broken.alias
    const next = await plan([both[0]!])
    expect(summary(next.changes)).toContain("create task shop_prod_hello")
    await next.apply()
    expect(cloud.functions.get("shop_prod_hello")).toMatchObject({ alias: "1", latest: { State: "Active" } })
  })

  it("names every task that failed, and starts nothing new after a failure", async () => {
    const many = Array.from({ length: 12 }, (_, index) => {
      const id = `t${index}`
      return from("hello", { ...hello, id } as AnyTask)
    })
    cloud.handlers.CreateFunction = ({ FunctionName }) => {
      throw Object.assign(new Error(`no ${FunctionName}`), { name: "AccessDeniedException" })
    }
    const error: Error = await deploy(many).then(
      () => expect.unreachable(),
      (error) => error,
    )
    expect(error.message.split("\n")[0]).toMatch(
      /^Could not create task shop_prod_t\d+\. AWS: AccessDeniedException: no shop_prod_t\d+$/,
    )
    // One per call that was already on its way.
    expect(error.message.split("\n").length).toBeLessThan(many.length)
  })

  it("deletes versions that nothing can need any more", async () => {
    await deploy([both[0]!])
    await deploy([from("helloEdited", helloEdited)])
    await deploy([both[0]!])
    const { versions } = cloud.functions.get("shop_prod_hello")!
    const live = () => versions.filter(({ deleted }) => !deleted).map(({ Version }) => Version)
    // An accepted run may still be on its way to a version that was replaced a moment ago.
    expect(live()).toEqual(["1", "2", "3"])
    for (const version of versions) version.LastModified = new Date(Date.now() - 48 * 3_600_000).toISOString()
    cloud.runs = [{ function: "shop_prod_hello", arn: "kept", version: "2" }]
    await deploy([from("helloEdited", helloEdited)])
    // 2 still has a run, 3 was replaced just now and 4 is live.
    expect(live()).toEqual(["2", "3", "4"])
  })

  it("keeps logs for 30 days, or for as long as you say", async () => {
    await deploy([both[0]!])
    expect(cloud.logGroups.get("/aws/lambda/shop_prod_hello")).toBe(30)
    await deploy([both[0]!], { defaults: { logRetentionDays: 7 } })
    expect(cloud.logGroups.get("/aws/lambda/shop_prod_hello")).toBe(7)
    await deploy([both[0]!], { defaults: { logRetentionDays: false } })
    expect(cloud.logGroups.get("/aws/lambda/shop_prod_hello")).toBe(7)
    await expect(plan([both[0]!], { defaults: { logRetentionDays: 8 } })).rejects.toThrow("must be false or one of")
  })

  it("sends what could not run to the dead letter queue", async () => {
    const deadLetterArn = "arn:aws:sqs:eu-west-1:123456789012:failed"
    await deploy(both, { defaults: { deadLetterArn } })
    expect(cloud.functions.get("shop_prod_hello")!.latest.DeadLetterConfig).toEqual({ TargetArn: deadLetterArn })
    expect(cloud.groups.get("shop_prod")!.get("nightly")!.Target.DeadLetterConfig).toEqual({ Arn: deadLetterArn })
    expect(decodeURIComponent(cloud.roles.get("shop_prod_eu-west-1")!.policy)).toContain(deadLetterArn)
    // Taking it away again removes it everywhere.
    await deploy(both)
    expect(cloud.functions.get("shop_prod_hello")!.latest.DeadLetterConfig).toEqual({ TargetArn: "" })
    expect(cloud.groups.get("shop_prod")!.get("nightly")!.Target).not.toHaveProperty("DeadLetterConfig")
    expect(decodeURIComponent(cloud.roles.get("shop_prod_eu-west-1")!.policy)).not.toContain(deadLetterArn)

    const topic = { defaults: { deadLetterArn: "arn:aws:sns:eu-west-1:123456789012:failed" } }
    await expect(plan([both[1]!], topic)).rejects.toThrow("Use an SQS queue")
    await expect(plan(both, { defaults: { deadLetterArn: "failed" } })).rejects.toThrow("must be the ARN")
  })

  it("needs no access to IAM when tasks bring their own role", async () => {
    for (const name of Object.keys(cloud.handlers).filter((name) => /Role/.test(name))) {
      cloud.handlers[name] = () => {
        throw Object.assign(new Error("not allowed"), { name: "AccessDenied" })
      }
    }
    const role = "arn:aws:iam::123456789012:role/mine"
    await deploy(both, { defaults: { role } })
    expect(cloud.functions.get("shop_prod_hello")!.latest.Role).toBe(role)
    expect(cloud.groups.get("shop_prod")!.get("nightly")!.Target.RoleArn).toBe(role)
  })

  it("checks environment variables before changing anything", async () => {
    await expect(plan(both, { environment: { AWS_REGION: "x" } })).rejects.toThrow("Lambda sets AWS_REGION itself")
    await expect(plan(both, { environment: { BIG: "x".repeat(4_096) } })).rejects.toThrow("over Lambda's limit of 4096")
  })

  it("waits for a new role to become usable", async () => {
    cloud.roleDelay = 3
    await deploy([both[0]!])
    expect(cloud.writes.filter((name) => name === "CreateFunction")).toHaveLength(4)
  })

  it("keeps removed tasks unless pruning, but always stops their schedules", async () => {
    await deploy(both)
    const next = await plan([both[0]!])
    expect(next.orphans).toEqual(["shop_prod_nightly"])
    expect(summary(next.changes)).toContain("delete schedule nightly")
    await next.apply()
    expect(cloud.functions.has("shop_prod_nightly")).toBe(true)
    await deploy([both[0]!], { prune: true })
    expect([...cloud.functions.keys()]).toEqual(["shop_prod_hello"])
  })

  it("refuses to touch functions it did not make or that can't be durable", async () => {
    await deploy([both[0]!])
    const existing = cloud.functions.get("shop_prod_hello")!
    const { DurableConfig } = existing.latest
    delete existing.latest.DurableConfig
    await expect(plan(both)).rejects.toThrow("is not durable")
    existing.latest.DurableConfig = DurableConfig
    existing.tags = {}
    await expect(plan(both)).rejects.toThrow("was not made by portask")
  })

  it("refuses to take over a role it did not make", async () => {
    cloud.handlers.CreateRole!({ RoleName: "shop_prod_eu-west-1", AssumeRolePolicyDocument: "{}", Tags: [] })
    await expect(plan(both)).rejects.toThrow("IAM role named shop_prod_eu-west-1 exists")
  })

  it("attaches and detaches policies to match the tasks", async () => {
    const withPolicy = (policies: string[]) => [from("hello", { ...hello, platform: { aws: { policies } } })]
    await deploy(withPolicy(["arn:aws:iam::aws:policy/A", "arn:aws:iam::aws:policy/B"]))
    await deploy(withPolicy(["arn:aws:iam::aws:policy/B", "arn:aws:iam::aws:policy/C"]))
    expect(cloud.roles.get("shop_prod_eu-west-1")!.attached).toEqual([
      "arn:aws:iam::aws:policy/B",
      "arn:aws:iam::aws:policy/C",
    ])
  })

  it("checks settings before contacting AWS", async () => {
    const huge = task({ id: "huge", platform: { aws: { memory: 99_999 } }, run: async () => {} })
    await expect(plan([from("hello", huge)])).rejects.toThrow('platform.aws.memory of task "huge"')
  })
})

describe("destroy", () => {
  it("removes everything of one stage and nothing of another", async () => {
    await deploy(both)
    await deploy(both, { target: { app: "shop", stage: "dev" } })
    await (await destroyPlan()).apply()
    expect([...cloud.functions.keys()]).toEqual(["shop_dev_hello", "shop_dev_nightly"])
    expect([...cloud.roles.keys()]).toEqual(["shop_dev_eu-west-1"])
    expect([...cloud.groups.keys()]).toEqual(["shop_dev"])
  })

  it("stops unfinished runs, which would keep their function alive", async () => {
    await deploy(both)
    const statuses = ["RUNNING", "RUNNING", "PAUSED"]
    cloud.runs = statuses.map((status, n) => ({ function: "shop_prod_hello", arn: `run-${n}`, status }))
    await (await destroyPlan()).apply()
    expect(cloud.runs).toEqual([])
    expect(cloud.functions.size).toBe(0)
  })

  it("stops a run that starts while its task is being deleted", async () => {
    await deploy([both[0]!])
    const { DeleteFunction } = cloud.handlers
    cloud.handlers.DeleteFunction = (input) => {
      cloud.runs.push({ function: "shop_prod_hello", arn: "late" })
      DeleteFunction!(input)
    }
    await (await destroyPlan()).apply()
    expect(cloud.runs).toEqual([])
    expect(cloud.functions.size).toBe(0)
  })

  it("finishes a delete that a run is holding up", async () => {
    await deploy([both[0]!])
    cloud.functions.get("shop_prod_hello")!.latest.State = "Deleting"
    cloud.runs = [{ function: "shop_prod_hello", arn: "late" }]
    const next = await destroyPlan()
    expect(summary(next.changes)).toContain("delete task shop_prod_hello")
    await next.apply()
    expect(cloud.functions.size).toBe(0)
  })

  it("skips functions that AWS is still deleting, and refuses to deploy over them", async () => {
    await deploy(both)
    cloud.functions.get("shop_prod_hello")!.latest.State = "Deleting"
    expect(summary((await destroyPlan()).changes)).not.toContain("delete task shop_prod_hello")
    await expect(plan(both)).rejects.toThrow("AWS is still deleting the Lambda function shop_prod_hello")
    expect((await plan([both[1]!])).orphans).toEqual([])
  })

  it("leaves other schedules in the same group alone", async () => {
    await deploy(both)
    cloud.groups.get("shop_prod")!.set("mine", { Name: "mine", Target: { Arn: "arn:aws:sqs:eu-west-1:1:queue" } })
    await (await destroyPlan()).apply()
    expect([...cloud.groups.get("shop_prod")!.keys()]).toEqual(["mine"])
  })
})

describe("bundle", () => {
  it("runs from the uploaded zip alone, in plain Node", async () => {
    await deploy([both[0]!])
    const files = unzipSync(cloud.functions.get("shop_prod_hello")!.latest.zip)
    expect(Object.keys(files).sort()).toEqual(["index.mjs", "index.mjs.map"])
    // Outside the project, so a dependency missing from the bundle can't be found by accident.
    const folder = await mkdtemp(path.join(tmpdir(), "portask-bundle-"))
    try {
      for (const [name, content] of Object.entries(files)) await writeFile(path.join(folder, name), content)
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [path.join(import.meta.dirname, "fixtures/run-bundle.mjs"), pathToFileURL(path.join(folder, "index.mjs")).href],
        { timeout: 20_000 },
      )
      expect(JSON.parse(stdout)).toEqual(["SUCCEEDED", "hi"])
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  }, 30_000)
})

describe("bundle problems", () => {
  let folder: string
  const inFolder = (code: string) => {
    const entry = path.join(folder, "task.ts")
    return writeFile(entry, code).then(() => plan([{ file: entry, exportName: "t", task: hello }], { root: folder }))
  }
  beforeEach(async () => {
    folder = await mkdtemp(path.join(import.meta.dirname, ".tmp-bundle-"))
    return () => rm(folder, { recursive: true, force: true })
  })

  it("names the file and line of a missing import", async () => {
    await expect(inFolder('import "./nope"\nexport const t = 1')).rejects.toThrow(
      'task.ts:1 Could not resolve "./nope"',
    )
  })

  it("gives CommonJS packages the names they expect", async () => {
    await writeFile(path.join(folder, "legacy.cjs"), "module.exports = [typeof __dirname, typeof __filename]")
    await (
      await inFolder(`import { task } from "portask"
import types from "./legacy.cjs"
if (types.join() !== "string,string") throw new Error("missing: " + types)
export const t = task({ id: "hello", run: async () => types })`)
    ).apply()
    const output = path.join(folder, "index.mjs")
    await writeFile(output, unzipSync(cloud.functions.get("shop_prod_hello")!.latest.zip)["index.mjs"]!)
    await promisify(execFile)(process.execPath, [output])
  })

  it("allows code that defines its own require", async () => {
    await (
      await inFolder(`import { createRequire } from "node:module"
import { task } from "portask"
const require = createRequire(import.meta.url)
export const t = task({ id: "hello", run: async () => require("node:os").EOL })`)
    ).apply()
    const output = path.join(folder, "index.mjs")
    await writeFile(output, unzipSync(cloud.functions.get("shop_prod_hello")!.latest.zip)["index.mjs"]!)
    await promisify(execFile)(process.execPath, ["--check", output])
  })
})

describe("toAwsCron", () => {
  it.each([
    ["*/15 * * * *", "cron(0,15,30,45 * * * ? *)"],
    ["0 9 * * 0", "cron(0 9 ? * SUN *)"],
    ["0 9 * * 7", "cron(0 9 ? * SUN *)"],
    ["30 6 1,15 * *", "cron(30 6 1,15 * ? *)"],
    ["0 0 1 JAN-MAR *", "cron(0 0 1 1,2,3 ? *)"],
  ])("converts %s", (cron, expected) => {
    expect(toAwsCron(cron)).toBe(expected)
  })

  it("rejects what AWS can't express", () => {
    expect(() => toAwsCron("0 0 1 * 1")).toThrow("day of the month and a day of the week")
  })
})
