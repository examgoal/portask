import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { watch } from "chokidar"
import { Cron } from "croner"
import { type AnyTask, DEFAULT_DEV_PORT } from "portask"
import type { LocalRuntime, LogLine, RunState } from "portask/local"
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
  await writeFile(addressFile, server.url)

  const schedule = () => {
    for (const cron of crons.values()) cron.stop()
    crons = options.schedules === false ? new Map() : scheduleTasks(runtime)
  }
  schedule()

  const reload = async () => {
    try {
      loaded = await loadTasks(project)
      runtime.setTasks(loaded.tasks.map(({ task }) => task))
      loadError = undefined
      schedule()
      options.onLoad?.(loaded)
    } catch (error) {
      loadError = (error as Error).message
      options.onLoadError?.(error as Error)
    }
    server.notify()
  }
  const watcher = options.watch === false ? undefined : watchSources(project.root, reload)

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
        new Cron(task.schedule!.cron, { timezone: task.schedule!.timezone, mode: "5-part" }, start(task)),
      ]),
  )
}

function watchSources(root: string, reload: () => Promise<void>) {
  let timer: NodeJS.Timeout | undefined
  let queue = Promise.resolve()
  const ignored = (file: string) =>
    path
      .relative(root, file)
      .split(path.sep)
      .some((part) => part === "node_modules" || part === "dist" || (part.startsWith(".") && part !== ".."))
  return watch(root, { ignored, ignoreInitial: true }).on("all", (_event, file) => {
    if (!/\.([cm]?[jt]sx?|json)$/.test(file)) return
    clearTimeout(timer)
    timer = setTimeout(() => (queue = queue.then(reload)), 120)
  })
}
