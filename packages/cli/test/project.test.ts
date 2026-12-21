import { mkdir, symlink } from "node:fs/promises"
import path from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { loadDefinitions, loadProject } from "../src/project.ts"
import { config, makeProject } from "./helpers.ts"

let cleanUp: (() => Promise<void>) | undefined
async function project(files: Record<string, string>) {
  const made = await makeProject({ "portask.config.ts": config, ...files })
  cleanUp = made.remove
  return made
}

afterEach(async () => {
  await cleanUp?.()
  vi.unstubAllEnvs()
})

it("finds the config from a subfolder", async () => {
  const { root } = await project({ "src/deep/file.ts": "" })
  expect(await loadProject(path.join(root, "src/deep"))).toMatchObject({ root, config: { app: "test" } })
})

it("explains a missing or empty config", async () => {
  await expect(loadProject(import.meta.dirname)).rejects.toThrow('Run "portask init"')
  const { root, write } = await project({})
  await write("portask.config.ts", "export const app = 1")
  await expect(loadProject(root)).rejects.toThrow("must have a default export")
})

it("reads .env before the config, without replacing variables that are already set", async () => {
  vi.stubEnv("PORTASK_TEST_SET", "shell")
  vi.stubEnv("PORTASK_TEST_NEW", undefined)
  const { root } = await project({
    ".env": "PORTASK_TEST_SET=file\nPORTASK_TEST_NEW=file\n",
    "portask.config.ts": `import { defineConfig } from "portask"
export default defineConfig({ app: "test", tasks: [process.env.PORTASK_TEST_SET!, process.env.PORTASK_TEST_NEW!] })`,
  })
  expect((await loadProject(root)).config.tasks).toEqual(["shell", "file"])
})

it("collects tasks and events, and shares modules between files", async () => {
  const { root } = await project({
    "src/shared.ts": "export const calls: string[] = []",
    "src/tasks/a.ts": `import { event, task, unchecked } from "portask"
import { calls } from "../shared"
calls.push("a")
export const answer = event({ id: "answer", schema: unchecked<string>() })
export const a = task({ id: "a", run: async () => calls.length })`,
    "src/tasks/nested/b.ts": `import { task } from "portask"
import { calls } from "../../shared"
import { a } from "../a"
calls.push("b")
export { a }
export const b = task({ id: "b", run: async () => calls.length })`,
    "src/tasks/a.test.ts": 'throw new Error("must not be loaded")',
  })
  const { tasks, events } = await loadDefinitions(await loadProject(root))
  expect(tasks.map(({ task, exportName, file }) => [task.id, exportName, path.relative(root, file)])).toEqual([
    ["a", "a", path.join("src", "tasks", "a.ts")],
    ["b", "b", path.join("src", "tasks", "nested", "b.ts")],
  ])
  expect(events.map(({ id }) => id)).toEqual(["answer"])
  expect(await tasks[0]!.task.run(undefined, undefined as never)).toBe(2)
})

it("runs TypeScript from other packages of the workspace, and leaves installed ones to Node", async () => {
  const { root } = await project({
    // Like a workspace package: linked into node_modules, with its real files elsewhere.
    "packages/shared/package.json": '{ "name": "@acme/shared", "type": "module", "exports": "./index.ts" }',
    "packages/shared/index.ts": 'export { Size } from "./size"\nexport { version } from "installed"',
    "packages/shared/size.ts": 'export enum Size { Small = "s" }',
    // Only visible from inside the shared package.
    "packages/shared/node_modules/installed/package.json": '{ "name": "installed", "main": "./index.cjs" }',
    "packages/shared/node_modules/installed/index.cjs": 'exports.version = "1.0"',
    "app/portask.config.ts": config,
    "app/src/tasks/a.ts": `import { task } from "portask"
import { Size, version } from "@acme/shared"
export const a = task({ id: "a", run: async () => [Size.Small, version, typeof __dirname] })`,
  })
  await mkdir(path.join(root, "app/node_modules/@acme"), { recursive: true })
  await symlink(path.join(root, "packages/shared"), path.join(root, "app/node_modules/@acme/shared"), "junction")
  const { tasks, sources } = await loadDefinitions(await loadProject(path.join(root, "app")))
  expect(await tasks[0]!.task.run(undefined, undefined as never)).toEqual(["s", "1.0", "string"])
  expect(sources).toContain(path.join(root, "packages/shared/size.ts"))
  expect(sources.some((file) => file.includes("index.cjs"))).toBe(false)
})

it("lets a step import a module later, even after a reload", async () => {
  const { root } = await project({
    "src/lazy.ts": "export const value = 42",
    "src/tasks/a.ts": `import { task } from "portask"
export const a = task({ id: "a", run: async () => (await import("../lazy")).value })`,
  })
  const loaded = await loadProject(root)
  const { tasks } = await loadDefinitions(loaded)
  await loadDefinitions(loaded)
  expect(await tasks[0]!.task.run(undefined, undefined as never)).toBe(42)
})

it.each([
  [
    "two tasks with one id",
    { "b.ts": 'import { task } from "portask"\nexport const b = task({ id: "a", run: async () => 1 })' },
    'Two tasks have the id "a"',
  ],
  ["a syntax error", { "b.ts": "export const = 1" }, `${path.join("src", "tasks", "b.ts")}:1`],
])("explains %s", async (_, files, message) => {
  const { root, write } = await project({
    "src/tasks/a.ts": 'import { task } from "portask"\nexport const a = task({ id: "a", run: async () => 1 })',
  })
  for (const [name, content] of Object.entries(files)) await write(`src/tasks/${name}`, content)
  await expect(loadDefinitions(await loadProject(root))).rejects.toThrow(message)
})

it("explains when nothing matches", async () => {
  const { root, write } = await project({})
  const loaded = await loadProject(root)
  await expect(loadDefinitions(loaded)).rejects.toThrow("No files match")
  await write("src/tasks/empty.ts", "export const nothing = 1")
  await expect(loadDefinitions(loaded)).rejects.toThrow("No tasks or functions are exported")
})

it("finds functions and topics, in either folder", async () => {
  const project = await makeProject({
    "portask.config.ts": config,
    "src/functions/a.ts": `import { http, queue, subscribe, task, topic, unchecked } from "portask"
export const paid = topic({ id: "paid", schema: unchecked<string>() })
const hidden = topic({ id: "hidden", schema: unchecked<string>() })
export const receipt = subscribe({ id: "receipt", topic: hidden, run: () => {} })
export const get = http({ id: "get", route: "GET /", run: () => {} })
export const work = task({ id: "work", run: async () => {} })`,
    "src/tasks/b.ts": `import { queue, unchecked } from "portask"
export { paid } from "../functions/a.js"
export const jobs = queue({ id: "jobs", schema: unchecked<string>(), run: () => {} })`,
  })
  const found = await loadDefinitions(await loadProject(project.root))
  expect(found.functions.map(({ fn }) => [fn.id, fn.kind])).toEqual([
    ["get", "http"],
    ["jobs", "queue"],
    ["receipt", "subscriber"],
  ])
  expect(found.topics.map(({ id }) => id)).toEqual(["hidden", "paid"])
  expect(found.tasks.map(({ task }) => task.id)).toEqual(["work"])

  await project.write(
    "src/tasks/b.ts",
    'import { task } from "portask"\nexport const get = task({ id: "get", run: async () => {} })',
  )
  await expect(loadDefinitions(await loadProject(project.root))).rejects.toThrow(/"get" is taken twice: by a function/)
  await project.write(
    "src/tasks/b.ts",
    'import { http } from "portask"\nexport const root = http({ id: "root", route: "GET /", run: () => {} })',
  )
  await expect(loadDefinitions(await loadProject(project.root))).rejects.toThrow("have the same route: GET /")
  await project.remove()
})
