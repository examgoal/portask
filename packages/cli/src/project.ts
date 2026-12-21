import { createHash } from "node:crypto"
import { existsSync, globSync } from "node:fs"
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { build } from "esbuild"
import { type AnyEvent, type AnyTask, isEvent, isTask, type PortaskConfig } from "portask"
import { UserError } from "./errors.ts"

export const WORK_DIR = ".portask"
const CONFIG_NAMES = ["ts", "mts", "js", "mjs"].map((extension) => `portask.config.${extension}`)
const DEFAULT_TASKS = ["src/tasks/**/*.ts"]

export interface Project {
  root: string
  config: PortaskConfig
}

export interface FoundTask {
  task: AnyTask
  /** Absolute path of the file that exports it. */
  file: string
  exportName: string
}

export interface LoadedTasks {
  tasks: FoundTask[]
  events: AnyEvent[]
}

export async function loadProject(cwd = process.cwd()): Promise<Project> {
  let root = path.resolve(cwd)
  let file: string | undefined
  while (true) {
    file = CONFIG_NAMES.map((name) => path.join(root, name)).find(existsSync)
    if (file) break
    const parent = path.dirname(root)
    if (parent === root) {
      throw new UserError('No portask.config.ts found here or in a parent folder. Run "portask init" to create one.')
    }
    root = parent
  }
  // Variables that are already set win over the file.
  const envFile = path.join(root, ".env")
  if (existsSync(envFile)) process.loadEnvFile(envFile)
  const [module] = await importFiles(root, [file], "config")
  const config = module?.default as PortaskConfig | undefined
  if (!config?.app) throw new UserError(`${path.basename(file)} must have a default export made with defineConfig()`)
  return { root, config }
}

/** Imports every task file and collects the tasks and events it exports. */
export async function loadTasks({ root, config }: Project): Promise<LoadedTasks> {
  const patterns = config.tasks ?? DEFAULT_TASKS
  const files = globSync(patterns, { cwd: root, exclude: (name) => name === "node_modules" || name === WORK_DIR })
    .filter((file) => !/\.(test|spec|d)\.[cm]?ts$/.test(file))
    .map((file) => path.join(root, file))
    .sort()
  if (files.length === 0) throw new UserError(`No task files match ${patterns.join(", ")} in ${root}`)

  const tasks = new Map<string, FoundTask>()
  const events = new Map<string, AnyEvent>()
  const modules = await importFiles(root, files, "tasks")
  for (const [index, module] of modules.entries()) {
    const file = files[index]!
    for (const [exportName, value] of Object.entries(module)) {
      if (isEvent(value)) events.set(value.id, value)
      if (!isTask(value)) continue
      const other = tasks.get(value.id)
      // The same task can be exported from several files. Two different ones can't share an id.
      if (other && other.task !== value) {
        const [a, b] = [other.file, file].map((name) => path.relative(root, name))
        throw new UserError(`Two tasks have the id "${value.id}": one in ${a} and one in ${b}`)
      }
      if (!other) tasks.set(value.id, { task: value, file, exportName })
    }
  }
  if (tasks.size === 0) throw new UserError(`No tasks are exported from ${patterns.join(", ")}`)
  return { tasks: [...tasks.values()].sort((a, b) => a.task.id.localeCompare(b.task.id)), events: [...events.values()] }
}

/**
 * Bundles TypeScript files together and imports them. Packages stay external, so tasks use the
 * versions installed in the project. Every call gives fresh modules, which is what makes reloading work.
 */
async function importFiles(root: string, files: string[], label: string): Promise<Record<string, unknown>[]> {
  const parent = path.join(root, WORK_DIR, "build")
  const id = createHash("sha256").update(`${Date.now()}${process.pid}${Math.random()}`).digest("hex").slice(0, 10)
  const outdir = path.join(parent, `${label}-${id}`)
  await mkdir(outdir, { recursive: true })
  await writeFile(path.join(root, WORK_DIR, ".gitignore"), "*\n")
  try {
    await build({
      entryPoints: files.map((file, index) => ({ in: file, out: String(index) })),
      absWorkingDir: root,
      outdir,
      outExtension: { ".js": ".mjs" },
      bundle: true,
      // One copy of modules that several files share, so that a task keeps its identity.
      splitting: true,
      packages: "external",
      platform: "node",
      format: "esm",
      target: "node22",
      sourcemap: "inline",
      logLevel: "silent",
    })
    return await Promise.all(files.map((_, index) => import(pathToFileURL(path.join(outdir, `${index}.mjs`)).href)))
  } catch (error) {
    throw describeBuildError(error, root)
  } finally {
    await rm(outdir, { recursive: true, force: true })
  }
}

function describeBuildError(error: unknown, root: string): unknown {
  const errors = (error as { errors?: { text: string; location?: { file: string; line: number } | null }[] }).errors
  if (!Array.isArray(errors)) return error
  return new UserError(
    errors
      .map(({ text, location }) =>
        location ? `${path.relative(root, path.resolve(root, location.file))}:${location.line} ${text}` : text,
      )
      .join("\n"),
  )
}

/** Loads the project's own copy of the local engine, so that `instanceof` works on errors in tasks. */
export async function importLocalEngine(root: string): Promise<typeof import("portask/local")> {
  const require = createRequire(path.join(root, "package.json"))
  let entry: string
  try {
    entry = require.resolve("portask/local")
  } catch {
    throw new UserError("portask is not installed in this project. Install it with your package manager.")
  }
  return import(pathToFileURL(entry).href)
}

/** Removes builds left behind by a process that was killed. Recent ones may belong to a running command. */
export async function cleanBuilds(root: string): Promise<void> {
  const parent = path.join(root, WORK_DIR, "build")
  for (const name of await readdir(parent).catch(() => [])) {
    const folder = path.join(parent, name)
    const { mtimeMs } = await stat(folder).catch(() => ({ mtimeMs: Date.now() }))
    if (Date.now() - mtimeMs > 60_000) await rm(folder, { recursive: true, force: true })
  }
}
