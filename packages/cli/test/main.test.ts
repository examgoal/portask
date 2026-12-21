import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { promisify, stripVTControlCharacters } from "node:util"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { toAppName } from "../src/commands/init.ts"
import { startDev } from "../src/dev/index.ts"
import { main } from "../src/main.ts"
import { loadDefinitions, loadProject } from "../src/project.ts"
import { columns, elapsed } from "../src/ui.ts"
import { config, makeProject } from "./helpers.ts"

let output = ""
let project: Awaited<ReturnType<typeof makeProject>>

const run = async (...argv: string[]) => {
  output = ""
  const code = await main(argv)
  return { code, output: stripVTControlCharacters(output) }
}

beforeEach(async () => {
  const collect = (text: unknown) => {
    output += text
    return true
  }
  vi.spyOn(process.stdout, "write").mockImplementation(collect)
  vi.spyOn(process.stderr, "write").mockImplementation(collect)
  project = await makeProject({ "package.json": '{ "dependencies": { "portask": "*" } }' })
  vi.spyOn(process, "cwd").mockReturnValue(project.root)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await project.remove()
})

it("explains itself and its mistakes", async () => {
  expect(await run()).toMatchObject({ code: 0, output: expect.stringContaining("portask deploy") })
  expect(await run("deploy", "--help")).toMatchObject({ code: 0, output: expect.stringContaining("--dry-run") })
  expect(await run("constructor")).toEqual({ code: 1, output: expect.stringContaining('no command "constructor"') })
  expect(await run("runs", "--nope")).toMatchObject({ code: 1, output: expect.stringContaining("--nope") })
  expect(await run("destroy")).toMatchObject({ code: 1, output: expect.stringContaining("Which stage?") })
  expect(await run("dev", "--port", "x")).toMatchObject({ code: 1, output: expect.stringContaining("portask init") })
})

it("creates a project that loads, and never overwrites files", async () => {
  vi.stubEnv("npm_config_user_agent", "npm/11.0.0 node/v22")
  const first = await run("init", "my-shop")
  expect(first).toMatchObject({ code: 0, output: expect.stringContaining("created portask.config.ts") })
  expect(first.output).toContain("npm install @portask/aws\n")
  const loaded = await loadProject(project.root)
  expect(loaded.config.app).toBe("my-shop")
  expect((await loadDefinitions(loaded)).tasks.map(({ task }) => task.id)).toEqual(["hello"])
  expect((await loadDefinitions(loaded)).functions.map(({ fn }) => fn.id)).toEqual(["greet"])

  await project.write("pnpm-lock.yaml", "")
  expect((await run("init")).output).toContain("pnpm add @portask/aws\n")
  expect(await run("init", "other")).toMatchObject({ code: 0, output: expect.stringContaining("already exists") })
  expect(await readFile(path.join(project.root, "portask.config.ts"), "utf8")).toContain('"my-shop"')
})

it("checks a deploy before contacting AWS", async () => {
  await run("init", "my-shop")
  await project.write(
    "portask.config.ts",
    config.replace('app: "test"', 'app: "test", env: ["PORTASK_TEST_A", "PORTASK_TEST_B"]'),
  )
  vi.stubEnv("PORTASK_TEST_A", "set")
  expect(await run("deploy", "--dry-run")).toEqual({
    code: 1,
    output: expect.stringContaining("Set PORTASK_TEST_B in"),
  })
})

it("can't reach a real AWS account from these tests", async () => {
  await run("init", "my-shop")
  expect(await run("deploy", "--dry-run")).toEqual({ code: 1, output: expect.stringContaining("127.0.0.1:9") })
})

it("says what to do without a dev server", async () => {
  await run("init", "my-shop")
  vi.stubEnv("PORTASK_DEV_URL", "http://127.0.0.1:9")
  for (const argv of [["runs"], ["trigger", "hello", '{"name":"a"}']]) {
    expect(await run(...argv)).toMatchObject({ code: 1, output: expect.stringContaining('Is "portask dev" running?') })
  }
  expect(await run("trigger", "helo")).toMatchObject({
    code: 1,
    output: expect.stringContaining("It has: hello, greet"),
  })
  expect(await run("trigger", "hello", "{name}")).toMatchObject({
    code: 1,
    output: expect.stringContaining("not valid JSON"),
  })
})

it("prints JSON for scripts, and never talks to another project's dev server", async () => {
  await run("init", "my-shop")
  const session = await startDev({ project: await loadProject(project.root), port: 4600, watch: false })
  try {
    const finished = await run("trigger", "hello", '{"name":"Ada"}', "--wait", "--json")
    expect(finished.code).toBe(0)
    const { id, ...rest } = JSON.parse(finished.output)
    expect(rest).toMatchObject({ taskId: "hello", status: "completed" })
    expect(JSON.parse((await run("runs", "--json")).output)).toMatchObject([{ id, status: "completed" }])
    expect(JSON.parse((await run("runs", id, "--json")).output)).toMatchObject({ id, output: rest.output })

    const other = await makeProject({ "portask.config.ts": config })
    vi.spyOn(process, "cwd").mockReturnValue(other.root)
    vi.stubEnv("PORTASK_DEV_URL", session.url)
    expect(await run("runs")).toMatchObject({
      code: 1,
      output: expect.stringContaining('The dev server of "my-shop" is listening'),
    })
    await other.remove()
  } finally {
    await session.close()
  }
})

it("triggers functions, queues and topics", async () => {
  await run("init", "my-shop")
  await project.write(
    "src/functions/more.ts",
    `import { fn, queue, subscribe, topic, unchecked } from "portask"
export const paid = topic({ id: "paid", schema: unchecked<{ n: number }>() })
export const onPaid = subscribe({ id: "on-paid", topic: paid, run: () => {} })
export const jobs = queue({ id: "jobs", schema: unchecked<{ n: number }>(), run: () => {} })
export const add = fn({ id: "add", input: unchecked<{ n: number }>(), run: ({ n }) => ({ sum: n + 1, at: new Date(0) }) })
`,
  )
  const session = await startDev({ project: await loadProject(project.root), port: 4620, watch: false })
  try {
    expect(await run("trigger", "add", '{"n":1}')).toMatchObject({ code: 0, output: expect.stringContaining("sum: 2") })
    expect(JSON.parse((await run("trigger", "add", '{"n":1}', "--json")).output)).toEqual({
      output: { sum: 2, at: { $portask: "date", v: "1970-01-01T00:00:00.000Z" } },
    })
    expect((await run("trigger", "paid", '{"n":1}')).output).toContain("Published to paid")
    expect((await run("trigger", "jobs", '{"n":1}', "--delay", "1s")).output).toContain("Sent to jobs")
    expect((await run("trigger", "greet")).output).toContain("GET /hello/{name}")
    expect((await run("trigger", "on-paid")).output).toContain("portask trigger paid")
    expect((await run("trigger", "add", "{}", "--wait")).output).toContain("--wait doesn't apply")
    expect(session.runtime.functions.calls.map((call) => call.functionId)).toEqual(["on-paid", "add", "add"])
  } finally {
    await session.close()
  }
})

it("ends when a task file leaves something open", async () => {
  await run("init", "my-shop")
  await project.write("src/open.ts", "setInterval(() => {}, 1_000)\nexport {}")
  await project.write(
    "src/tasks/open.ts",
    'import "../open"\nimport { task } from "portask"\nexport const open = task({ id: "open", run: async () => 1 })',
  )
  const bin = path.join(import.meta.dirname, "../dist/bin.mjs")
  const failed: any = await promisify(execFile)(process.execPath, [bin, "trigger", "nope"], {
    cwd: project.root,
    timeout: 8_000,
  }).catch((error) => error)
  expect(failed).toMatchObject({ code: 1, stderr: expect.stringContaining("It has: hello, open, greet") })
})

it("formats values", () => {
  expect([5, 1_500, 61_000, 3_700_000, 200_000_000].map(elapsed)).toEqual(["5ms", "1.5s", "1m 1s", "1h 1m", "2d 7h"])
  expect(
    columns([
      ["a", "b"],
      ["long", "c"],
    ]),
  ).toBe("a     b\nlong  c")
  expect(["My Shop!", "42-things", "...", "x".repeat(40)].map(toAppName)).toEqual([
    "my-shop",
    "things",
    "my-app",
    "x".repeat(30),
  ])
})
