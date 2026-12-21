import path from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { loadProject, loadTasks } from "../src/project.ts"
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
  const { tasks, events } = await loadTasks(await loadProject(root))
  expect(tasks.map(({ task, exportName, file }) => [task.id, exportName, path.relative(root, file)])).toEqual([
    ["a", "a", path.join("src", "tasks", "a.ts")],
    ["b", "b", path.join("src", "tasks", "nested", "b.ts")],
  ])
  expect(events.map(({ id }) => id)).toEqual(["answer"])
  expect(await tasks[0]!.task.run(undefined, undefined as never)).toBe(2)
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
  await expect(loadTasks(await loadProject(root))).rejects.toThrow(message)
})

it("explains when nothing matches", async () => {
  const { root, write } = await project({})
  const loaded = await loadProject(root)
  await expect(loadTasks(loaded)).rejects.toThrow("No task files match")
  await write("src/tasks/empty.ts", "export const nothing = 1")
  await expect(loadTasks(loaded)).rejects.toThrow("No tasks are exported")
})
