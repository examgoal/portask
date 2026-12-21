import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { watch } from "chokidar"
import { Cron } from "croner"
import { type AnyTask, DEFAULT_DEV_PORT } from "portask"
import { parseCron } from "portask/adapter"
import type { LocalRuntime, LogLine, RunState } from "portask/local"
import { UserError } from "../errors.ts"
import { cleanBuilds, importLocalEngine, type LoadedTasks, loadTasks, type Project, WORK_DIR } from "../project.ts"
import { type Overview, startServer } from "./server.ts"
import { SqliteStore } from "./sqlite-store.ts"

export interface DevOptions {
  project: Project
  port: number
  /** Fail when the port is taken instead of trying the next one. */
  strictPort?: boolean
  schedules?: boolean
  watch?: boolean
  onRun?: (run: RunState) => void
  onLog?: (line: LogLine) => void
  onLoad?: (tasks: LoadedTasks) => void
  onLoadError?: (error: Error) => void
  /** Something changed that only a restart picks up. */
  onStale?: (file: string) => void
}

export interface DevSession {
  url: string
  runtime: LocalRuntime
  /** Unfinished runs from an earlier session that were picked up again. */
  resumed: number
  close(): Promise<void>
}

const ADDRESS_FILE = "dev-url"

/** Where this project's dev server listens. It may have moved because its usual port was taken. */
export async function devUrl(root: string): Promise<string> {
  const saved = await readFile(path.join(root, WORK_DIR, ADDRESS_FILE), "utf8").catch(() => undefined)
  return process.env.PORTASK_DEV_URL ?? saved ?? `http://127.0.0.1:${DEFAULT_DEV_PORT}`
}

/** Like {@link devUrl}, but makes sure that this project's dev server is what answers there. */
export async function findDevServer({ root, config }: Project): Promise<string> {
  const url = await devUrl(root)
  let app: unknown
  try {
    const response = await fetch(new URL("/api/overview", url))
    app = ((await response.json()) as { data?: Partial<Overview> }).data?.app
  } catch (cause) {
    throw new UserError(`Can't reach the dev server at ${url}. Is "portask dev" running?`, { cause })
  }
  if (app === config.app) return url
  throw new UserError(
    `${typeof app === "string" ? `The dev server of "${app}"` : "Another program"} is listening at ${url}. ` +
      `Start "portask dev" in this project first.`,
  )
}

/** Runs a project's tasks locally: engine, schedules, HTTP API and dashboard. */
export async function startDev(options: DevOptions): Promise<DevSession> {
  const { project } = options
  await mkdir(path.join(project.root, WORK_DIR), { recursive: true })
  await cleanBuilds(project.root)
  const { LocalRuntime } = await importLocalEngine(project.root)
  let loaded = await loadTasks(project)
  const store = new SqliteStore(path.join(project.root, WORK_DIR, "dev.db"))
  const statuses = new Map<string, string>()
  let crons = new Map<string, Cron>()
  let loadError: string | undefined

  const runtime: LocalRuntime = new LocalRuntime({
    tasks: loaded.tasks.map(({ task }) => task),
    store,
    onLog: (line) => options.onLog?.(line),
    onChange: (runId) => {
      server.notify(runId)
      const run = store.getRun(runId)
      if (!run || statuses.get(runId) === run.status) return
      if (run.status === "running") statuses.set(runId, run.status)
      else statuses.delete(runId)
      options.onRun?.(run)
    },
  })

  const overview = (): Overview => ({
    app: project.config.app,
    tasks: runtime.tasks.map((task) => ({
      id: task.id,
      takesInput: task.input !== undefined,
      ...(task.schedule && {
        schedule: {
          cron: task.schedule.cron,
          timezone: task.schedule.timezone,
          ...(crons.get(task.id)?.nextRun() && { nextAt: crons.get(task.id)!.nextRun()!.getTime() }),
        },
      }),
    })),
    ...(loadError && { loadError }),
  })

  const assets = fileURLToPath(new URL("./dashboard", import.meta.url))
  const server = await startServer(
    { runtime, store, overview, events: () => loaded.events, assets },
    options.port,
    options.strictPort ?? false,
  ).catch((error) => {
    store.close()
    throw error
  })
  const addressFile = path.join(project.root, WORK_DIR, ADDRESS_FILE)

  const schedule = () => {
    for (const cron of crons.values()) cron.stop()
    crons = options.schedules === false ? new Map() : scheduleTasks(runtime)
  }
  try {
    schedule()
    await writeFile(addressFile, server.url)
  } catch (error) {
    await server.close()
    store.close()
    throw error
  }

  const reload = async () => {
    try {
      loaded = await loadTasks(project)
      runtime.setTasks(loaded.tasks.map(({ task }) => task))
      loadError = undefined
      watcher?.add(loaded.sources)
      schedule()
      options.onLoad?.(loaded)
    } catch (error) {
      loadError = (error as Error).message
      options.onLoadError?.(error as Error)
    }
    server.notify()
  }
  const isSource = (file: string, event: string) =>
    loadError !== undefined || loaded.sources.includes(file) || (event !== "change" && /\.[cm]?[jt]sx?$/.test(file))
  const watcher = options.watch === false ? undefined : watchSources(project, isSource, reload, options.onStale)
  // Sources can be outside the project, in another package of the workspace.
  watcher?.add(loaded.sources)

  options.onLoad?.(loaded)
  const resumed = runtime.resume()
  return {
    url: server.url,
    runtime,
    resumed,
    async close() {
      for (const cron of crons.values()) cron.stop()
      await watcher?.close()
      runtime.close()
      await server.close()
      store.close()
      await rm(addressFile, { force: true })
    },
  }
}

function scheduleTasks(runtime: LocalRuntime): Map<string, Cron> {
  const start =
    ({ id }: AnyTask) =>
    (cron: Cron) => {
      const scheduledAt = (cron.currentRun() ?? new Date()).toISOString()
      void runtime.start({ taskId: id, payload: { portask: 1, scheduledAt } }, { trigger: "schedule" })
    }
  return new Map(
    runtime.tasks
      .filter((task) => task.schedule)
      .map((task) => [
        task.id,
        new Cron(expandCron(task.schedule!.cron), { timezone: task.schedule!.timezone, mode: "5-part" }, start(task)),
      ]),
  )
}

/** Spells out ranges and steps, which not every cron library reads in the same way. */
function expandCron(expression: string): string {
  const { minute, hour, dayOfMonth, month, dayOfWeek } = parseCron(expression)
  const field = (values: number[], all: number) => (values.length === all ? "*" : values.join(","))
  return [field(minute, 60), field(hour, 24), field(dayOfMonth, 31), field(month, 12), field(dayOfWeek, 7)].join(" ")
}

function watchSources(
  { root, file: configFile }: Project,
  isSource: (file: string, event: string) => boolean,
  reload: () => Promise<void>,
  onStale: ((file: string) => void) | undefined,
) {
  let timer: NodeJS.Timeout | undefined
  let queue = Promise.resolve()
  const envFile = path.join(root, ".env")
  const ignored = (file: string) =>
    file !== envFile &&
    path
      .relative(root, file)
      .split(path.sep)
      .some((part) => part === "node_modules" || part === "dist" || (part.startsWith(".") && part !== ".."))
  return watch(root, { ignored, ignoreInitial: true }).on("all", (event, file) => {
    if (file === envFile || file === configFile) return onStale?.(path.basename(file))
    if (!isSource(file, event)) return
    clearTimeout(timer)
    timer = setTimeout(() => (queue = queue.then(reload)), 120)
  })
}
