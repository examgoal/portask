import { createHash } from "node:crypto"
import { existsSync, globSync, rmSync } from "node:fs"
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { build, type Plugin } from "esbuild"
import {
  type AnyEvent,
  type AnyFunction,
  type AnyTask,
  type AnyTopic,
  isEvent,
  isFunction,
  isTask,
  isTopic,
  type PortaskConfig,
} from "portask"
import { checkRoutes } from "portask/adapter"
import { UserError } from "./errors.ts"

export const WORK_DIR = ".portask"
const CONFIG_NAMES = ["ts", "mts", "js", "mjs"].map((extension) => `portask.config.${extension}`)
const DEFAULT_TASKS = ["src/tasks/**/*.ts"]
const DEFAULT_FUNCTIONS = ["src/functions/**/*.ts"]

export interface Project {
  root: string
  /** Absolute path of the config file. */
  file: string
  config: PortaskConfig
}

interface Found {
  /** Absolute path of the file that exports it. */
  file: string
  exportName: string
}
export interface FoundTask extends Found {
  task: AnyTask
}
export interface FoundFunction extends Found {
  fn: AnyFunction
}

export interface Definitions {
  tasks: FoundTask[]
  functions: FoundFunction[]
  /** Exported topics, and those that only a subscriber uses. */
  topics: AnyTopic[]
  events: AnyEvent[]
  /** Absolute paths of every file that was bundled. */
  sources: string[]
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
  const {
    modules: [module],
  } = await importFiles(root, [file], "config")
  const config = module?.default as PortaskConfig | undefined
  if (!config?.app) throw new UserError(`${path.basename(file)} must have a default export made with defineConfig()`)
  return { root, file, config }
}

/** Imports the project's task and function files and collects what they export. */
export async function loadDefinitions({ root, config }: Project): Promise<Definitions> {
  const patterns = [...new Set([...(config.tasks ?? DEFAULT_TASKS), ...(config.functions ?? DEFAULT_FUNCTIONS)])]
  const files = globSync(patterns, { cwd: root, exclude: (name) => name === "node_modules" || name === WORK_DIR })
    .filter((file) => !/\.(test|spec|d)\.[cm]?ts$/.test(file))
    .map((file) => path.join(root, file))
    .sort()
  if (files.length === 0) throw new UserError(`No files match ${patterns.join(", ")} in ${root}`)

  const tasks: FoundTask[] = []
  const functions: FoundFunction[] = []
  const topics = new Map<string, AnyTopic>()
  const events = new Map<string, AnyEvent>()
  const byId = new Map<string, { value: unknown; what: string; file: string }>()
  /** Whether the value is new. It can be exported from several files, but two can't share an id. */
  const claim = (value: { id: string }, what: string, file: string): boolean => {
    const other = byId.get(value.id)
    if (!other) byId.set(value.id, { value, what, file })
    if (!other || other.value === value) return !other
    const [a, b] = [other.file, file].map((name) => path.relative(root, name))
    throw new UserError(
      other.what === what
        ? `Two ${what}s have the id "${value.id}": one in ${a} and one in ${b}`
        : `The id "${value.id}" is taken twice: by a ${other.what} in ${a} and by a ${what} in ${b}`,
    )
  }
  const addTopic = (topic: AnyTopic, file: string) => claim(topic, "topic", file) && topics.set(topic.id, topic)

  const { modules, sources } = await importFiles(root, files, "tasks")
  for (const [index, module] of modules.entries()) {
    const file = files[index]!
    for (const [exportName, value] of Object.entries(module)) {
      if (isEvent(value)) events.set(value.id, value)
      if (isTopic(value)) addTopic(value, file)
      if (isTask(value) && claim(value, "task", file)) tasks.push({ task: value, file, exportName })
      if (isFunction(value) && claim(value, "function", file)) {
        functions.push({ fn: value, file, exportName })
        if (value.kind === "subscriber") addTopic(value.topic, file)
      }
    }
  }
  if (tasks.length + functions.length === 0) {
    throw new UserError(`No tasks or functions are exported from ${patterns.join(", ")}`)
  }
  try {
    checkRoutes(functions.flatMap(({ fn }) => (fn.kind === "http" ? [fn] : [])))
  } catch (error) {
    throw new UserError((error as Error).message)
  }
  return {
    tasks: tasks.sort((a, b) => a.task.id.localeCompare(b.task.id)),
    functions: functions.sort((a, b) => a.fn.id.localeCompare(b.fn.id)),
    topics: [...topics.values()].sort((a, b) => a.id.localeCompare(b.id)),
    events: [...events.values()],
    sources,
  }
}

/** Folders with builds that this process has imported, oldest first. */
const builds: string[] = []
/** A step of a run in progress can still import something from the build it started with. */
const KEPT_BUILDS = 5

/**
 * Bundles TypeScript files together and imports them. Every call gives fresh modules, which is what
 * makes reloading work.
 */
async function importFiles(
  root: string,
  files: string[],
  label: string,
): Promise<{ modules: Record<string, unknown>[]; sources: string[] }> {
  const parent = path.join(root, WORK_DIR, "build")
  const id = createHash("sha256").update(`${Date.now()}${process.pid}${Math.random()}`).digest("hex").slice(0, 10)
  const outdir = path.join(parent, `${label}-${id}`)
  await mkdir(outdir, { recursive: true })
  await writeFile(path.join(root, WORK_DIR, ".gitignore"), "*\n")
  if (builds.length === 0) {
    process.once("exit", () => {
      for (const folder of builds) rmSync(folder, { recursive: true, force: true })
    })
  }
  builds.push(outdir)
  while (builds.length > KEPT_BUILDS) await rm(builds.shift()!, { recursive: true, force: true })
  try {
    const { metafile } = await build({
      entryPoints: files.map((file, index) => ({ in: file, out: String(index) })),
      absWorkingDir: root,
      outdir,
      outExtension: { ".js": ".mjs" },
      bundle: true,
      // One copy of modules that several files share, so that a task keeps its identity.
      splitting: true,
      plugins: [installedPackages(root)],
      // The same names that a deployed bundle has.
      banner: {
        js: [
          `import { createRequire as __createRequire } from "node:module";`,
          `const require = __createRequire(import.meta.url);`,
          `var __filename = import.meta.filename, __dirname = import.meta.dirname;`,
        ].join(" "),
      },
      metafile: true,
      platform: "node",
      format: "esm",
      target: "node22",
      sourcemap: "inline",
      logLevel: "silent",
    })
    const modules = files.map((_, index) => import(pathToFileURL(path.join(outdir, `${index}.mjs`)).href))
    const sources = Object.keys(metafile.inputs).map((file) => path.resolve(root, file))
    return { modules: await Promise.all(modules), sources }
  } catch (error) {
    throw describeBuildError(error, root)
  }
}

/**
 * Leaves installed packages to Node, so that tasks use the project's own versions. Packages of the
 * same workspace are bundled, because they may be TypeScript that Node can't run.
 */
function installedPackages(root: string): Plugin {
  const RESOLVED = Symbol("resolved")
  return {
    name: "installed-packages",
    setup({ onResolve, resolve }) {
      onResolve({ filter: /^[^./]/ }, async ({ path: name, kind, importer, resolveDir, pluginData }) => {
        if (kind === "entry-point" || pluginData === RESOLVED) return
        // Linked while working on portask itself. Two copies would break `instanceof`.
        if (/^(portask|@portask\/[^/]+)(\/|$)/.test(name)) return { path: name, external: true }
        const found = await resolve(name, { kind, importer, resolveDir, pluginData: RESOLVED })
        if (found.errors.length > 0 || found.external) return
        if (!found.path.includes(`${path.sep}node_modules${path.sep}`)) return
        // The build runs from the project, which may not see what a package of the workspace has installed.
        const fromRoot = await resolve(name, { kind, resolveDir: root, pluginData: RESOLVED })
        return { path: fromRoot.path === found.path ? name : pathToFileURL(found.path).href, external: true }
      })
    },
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
