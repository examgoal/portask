import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { watch } from "chokidar"
import { Cron } from "croner"
import { type AnyFunction, DEFAULT_DEV_PORT, type Schedule } from "portask"
import { parseCron } from "portask/adapter"
import type { CallLog, FunctionCall, LocalRuntime, LogLine, RunState } from "portask/local"
import { UserError } from "../errors.ts"
import {
  cleanBuilds,
  type Definitions,
  importLocalEngine,
  loadDefinitions,
  type Project,
  WORK_DIR,
} from "../project.ts"
import { type ApiServer, startApiServer } from "./api-server.ts"
import { type FunctionSummary, type Overview, type ScheduleSummary, startServer } from "./server.ts"
import { SqliteStore } from "./sqlite-store.ts"

export interface DevOptions {
  project: Project
  port: number
  /** Fail when the port is taken instead of trying the next one. */
  strictPort?: boolean
  /** Where `http` functions are served. Default: the first free port after `port`. */
  apiPort?: number
  schedules?: boolean
  watch?: boolean
  onRun?: (run: RunState) => void
  onLog?: (line: LogLine) => void
  onCall?: (call: FunctionCall) => void
  onCallLog?: (call: FunctionCall, line: CallLog) => void
  onLoad?: (definitions: Definitions) => void
  onLoadError?: (error: Error) => void
  /** Something changed that only a restart picks up. */
  onStale?: (file: string) => void
}

export interface DevSession {
  url: string
  /** Where the `http` functions are, if there are any. */
  readonly apiUrl: string | undefined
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

/** Runs a project's tasks and functions locally: engine, schedules, endpoints and dashboard. */
export async function startDev(options: DevOptions): Promise<DevSession> {
  const { project } = options
  await mkdir(path.join(project.root, WORK_DIR), { recursive: true })
  await cleanBuilds(project.root)
  const { LocalRuntime } = await importLocalEngine(project.root)
  let loaded = await loadDefinitions(project)
  const store = new SqliteStore(path.join(project.root, WORK_DIR, "dev.db"))
  const statuses = new Map<string, string>()
  let crons = new Map<string, Cron>()
  let loadError: string | undefined

  const runtime: LocalRuntime = new LocalRuntime({
    tasks: loaded.tasks.map(({ task }) => task),
    functions: loaded.functions.map(({ fn }) => fn),
    topics: loaded.topics,
    store,
    onCall: (call) => {
      server.notify(call.functionId)
      options.onCall?.(call)
    },
    onCallLog: (call, line) => {
      server.notify(call.functionId)
      options.onCallLog?.(call, line)
    },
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
      ...(task.schedule && { schedule: summarize(task.schedule, crons.get(task.id)) }),
    })),
    functions: runtime.functions.functions.map((fn) => describeFunction(fn, crons.get(fn.id))),
    topics: runtime.functions.topics.map(({ id }) => id),
    ...(api && { apiUrl: api.url }),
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
    crons = options.schedules === false ? new Map() : startSchedules(runtime)
  }
  let api: ApiServer | undefined
  /** Only once there is something to serve, which can be after a reload. */
  const serveApi = async () => {
    if (api || !runtime.functions.functions.some(({ kind }) => kind === "http")) return
    const port = options.apiPort ?? Number(new URL(server.url).port) + 1
    api = await startApiServer(runtime.functions, project.config.http?.cors, port, options.apiPort !== undefined)
  }
  try {
    schedule()
    await serveApi()
    await writeFile(addressFile, server.url)
  } catch (error) {
    await server.close()
    store.close()
    throw error
  }

  const reload = async () => {
    try {
      loaded = await loadDefinitions(project)
      runtime.setTasks(loaded.tasks.map(({ task }) => task))
      runtime.functions.set(
        loaded.functions.map(({ fn }) => fn),
        loaded.topics,
      )
      await serveApi()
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
    get apiUrl() {
      return api?.url
    },
    runtime,
    resumed,
    async close() {
      for (const cron of crons.values()) cron.stop()
      await watcher?.close()
      runtime.close()
      await api?.close()
      await server.close()
      store.close()
      await rm(addressFile, { force: true })
    },
  }
}

function startSchedules(runtime: LocalRuntime): Map<string, Cron> {
  const start = (id: string, { cron, timezone }: Schedule, run: (scheduledAt: string) => Promise<unknown>) =>
    [
      id,
      new Cron(expandCron(cron), { timezone, mode: "5-part" }, (job: Cron) => {
        void run((job.currentRun() ?? new Date()).toISOString())
      }),
    ] as const
  return new Map([
    ...runtime.tasks.flatMap(({ id, schedule }) =>
      schedule
        ? [
            start(id, schedule, (scheduledAt) =>
              runtime.start({ taskId: id, payload: { portask: 1, scheduledAt } }, { trigger: "schedule" }),
            ),
          ]
        : [],
    ),
    ...runtime.functions.functions.flatMap((fn) =>
      fn.kind === "fn" && fn.schedule
        ? [
            start(fn.id, fn.schedule, (scheduledAt) =>
              runtime.functions.trigger({ functionId: fn.id, payload: { portask: 1, scheduledAt } }),
            ),
          ]
        : [],
    ),
  ])
}

function summarize({ cron, timezone }: Schedule, job: Cron | undefined): ScheduleSummary {
  const nextAt = job?.nextRun()?.getTime()
  return { cron, timezone, ...(nextAt !== undefined && { nextAt }) }
}

function describeFunction(fn: AnyFunction, job: Cron | undefined): FunctionSummary {
  const { id, kind } = fn
  switch (fn.kind) {
    case "http":
      return { id, kind, takesInput: fn.body !== undefined, route: fn.route }
    case "subscriber":
      return { id, kind, takesInput: true, topic: fn.topic.id }
    case "queue":
      return { id, kind, takesInput: true }
    case "fn":
      return {
        id,
        kind,
        takesInput: fn.input !== undefined || fn.on !== undefined,
        ...(fn.on && { event: fn.on.type }),
        ...(fn.schedule && { schedule: summarize(fn.schedule, job) }),
      }
  }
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
