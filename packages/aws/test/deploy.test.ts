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
const plan = (tasks: DeployOptions["tasks"], options: Partial<DeployOptions> = {}) =>
  planDeploy(
    { target, root: path.dirname(import.meta.dirname), tasks, clients: cloud.clients, ...options },
    async () => {},
  )
const deploy = async (...args: Parameters<typeof plan>) => (await plan(...args)).apply()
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
    cloud.handlers.PublishVersion = () => {
      throw new Error("connection lost")
    }
    const edited = [from("helloEdited", helloEdited), both[1]!]
    await expect(deploy(edited)).rejects.toThrow("connection lost")
    cloud.handlers = Object.assign(new FakeAws().handlers, { ...cloud.handlers, PublishVersion: publish(cloud) })
    await deploy(edited)
    expect(cloud.functions.get("shop_prod_hello")).toMatchObject({ alias: "2" })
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
    await (await planDestroy({ target, clients: cloud.clients })).apply()
    expect([...cloud.functions.keys()]).toEqual(["shop_dev_hello", "shop_dev_nightly"])
    expect([...cloud.roles.keys()]).toEqual(["shop_dev_eu-west-1"])
    expect([...cloud.groups.keys()]).toEqual(["shop_dev"])
  })

  it("stops unfinished runs, which would keep their function alive", async () => {
    await deploy(both)
    cloud.runs = [1, 2, 3].map((n) => ({ function: "shop_prod_hello", arn: `run-${n}` }))
    await (await planDestroy({ target, clients: cloud.clients })).apply()
    expect(cloud.runs).toEqual([])
    expect(cloud.functions.size).toBe(0)
  })

  it("skips functions that AWS is still deleting, and refuses to deploy over them", async () => {
    await deploy(both)
    cloud.functions.get("shop_prod_hello")!.latest.State = "Deleting"
    expect(summary((await planDestroy({ target, clients: cloud.clients })).changes)).not.toContain(
      "delete task shop_prod_hello",
    )
    await expect(plan(both)).rejects.toThrow("AWS is still deleting the Lambda function shop_prod_hello")
    expect((await plan([both[1]!])).orphans).toEqual([])
  })

  it("leaves other schedules in the same group alone", async () => {
    await deploy(both)
    cloud.groups.get("shop_prod")!.set("mine", { Name: "mine", Target: { Arn: "arn:aws:sqs:eu-west-1:1:queue" } })
    await (await planDestroy({ target, clients: cloud.clients })).apply()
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

function publish(cloud: FakeAws) {
  return ({ FunctionName }: { FunctionName: string }) => {
    const { latest, versions } = cloud.functions.get(FunctionName)!
    versions.push({ ...latest })
    return { Version: String(versions.length) }
  }
}
