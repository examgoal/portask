import { inspect } from "node:util"
import { DEFAULT_DEV_PORT } from "portask"
import type { CallLog, FunctionCall, RunState } from "portask/local"
import { startDev } from "../dev/index.ts"
import { type Definitions, loadProject } from "../project.ts"
import { columns, cyan, dim, elapsed, fail, green, print, red, strong, yellow } from "../ui.ts"
import { command, wholeNumber } from "./command.ts"

export const dev = command({
  usage: "dev",
  summary: "Run your tasks and functions on this machine, with a dashboard",
  flags: {
    port: {
      type: "string",
      value: "number",
      about: `Port to listen on. Default: ${DEFAULT_DEV_PORT}, or the next free one`,
    },
    "api-port": {
      type: "string",
      value: "number",
      about: "Port for your http functions. Default: the next free one after the dashboard's",
    },
    "no-schedules": { type: "boolean", about: "Don't start anything on a schedule" },
  },
  async run(_, values) {
    const project = await loadProject()
    const port = wholeNumber("port", values.port, DEFAULT_DEV_PORT, 65_535)
    const taskOf = new Map<string, string>()
    const apiPort = values["api-port"] && wholeNumber("api-port", values["api-port"], 0, 65_535)
    let loaded: Definitions | undefined

    // A stray error in background work must not take the server down with it.
    process.on("uncaughtException", (error) => fail(`Uncaught error: ${error?.stack ?? error}`))
    process.on("unhandledRejection", (error) => fail(`Unhandled rejection: ${inspect(error)}`))

    const session = await startDev({
      project,
      port,
      strictPort: values.port !== undefined,
      ...(apiPort && { apiPort }),
      schedules: !values["no-schedules"],
      onRun(run) {
        if (run.status === "running") taskOf.set(run.id, run.taskId)
        else taskOf.delete(run.id)
        print(`${stamp(run.endedAt ?? Date.now())} ${strong(run.taskId)} ${describeRun(run)}`)
      },
      onLog: (line) => printLog(taskOf.get(line.runId) ?? "", line),
      onCall(call) {
        if (call.status !== "running") print(`${stamp(call.endedAt!)} ${strong(call.functionId)} ${describeCall(call)}`)
      },
      onCallLog: ({ functionId }, line) => printLog(functionId, line),
      onLoad(definitions) {
        if (loaded) print(`${stamp(Date.now())} ${dim("reloaded your code")}`)
        loaded = definitions
      },
      onStale: (file) => print(`${stamp(Date.now())} ${yellow(`${file} changed. Restart portask dev to use it.`)}`),
      onLoadError: (error) =>
        fail(`Can't load your code, so the last working version keeps running.\n${error.message}`),
    })

    print(`\n${strong("portask dev")} ${project.config.app}\n`)
    print(
      columns([
        ["  Dashboard", cyan(session.url)],
        ...(session.apiUrl ? [["  API", cyan(session.apiUrl)]] : []),
        ...list(
          "Tasks",
          loaded!.tasks.map(({ task }) => task.id),
        ),
        ...list(
          "Functions",
          loaded!.functions.map(({ fn }) => fn.id),
        ),
        ...(session.resumed > 0
          ? [["  Resumed", `${session.resumed} unfinished ${session.resumed === 1 ? "run" : "runs"}`]]
          : []),
      ]),
    )
    const usualUrl = `http://127.0.0.1:${DEFAULT_DEV_PORT}`
    if (session.url !== usualUrl) {
      print(dim(`\n  Clients in your app look for ${usualUrl}. Set PORTASK_DEV_URL=${session.url} to point them here.`))
    }
    print()

    await new Promise<void>((resolve) => {
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        process.once(signal, () => {
          // A second Ctrl+C ends the process at once.
          process.once(signal, () => process.exit(130))
          resolve()
        })
      }
    })
    await session.close()
    // A step that is still running would keep the process alive. It runs again on the next start.
    process.exit(0)
  },
})

/** Runs older than this were left unfinished by an earlier session. */
const sessionStart = Date.now()

const stamp = (at: number): string => dim(new Date(at).toTimeString().slice(0, 8))

const list = (label: string, ids: string[]) => (ids.length > 0 ? [[`  ${label}`, ids.join(", ")]] : [])

function printLog(id: string, { at, level, message, data }: CallLog): void {
  const details = data && Object.keys(data).length > 0 ? ` ${dim(inspect(data, { breakLength: Infinity }))}` : ""
  print(`${stamp(at)} ${strong(id)} ${LEVELS[level](level)} ${message}${details}`)
}

const LEVELS: Record<CallLog["level"], (text: string) => string> = { debug: dim, info: cyan, warn: yellow, error: red }

function describeRun(run: RunState): string {
  if (run.status === "running") return `${run.startedAt < sessionStart ? "resumed" : "started"} ${dim(run.id)}`
  const time = dim(elapsed((run.endedAt ?? run.startedAt) - run.startedAt))
  if (run.status === "completed") return `${green("completed")} ${time}`
  const reason = run.error && run.status !== "cancelled" ? `\n         ${run.error.name}: ${run.error.message}` : ""
  return `${red(run.status)} ${time}${reason}`
}

function describeCall({ kind, status, input, output, error, attempt, startedAt, endedAt }: FunctionCall): string {
  const time = dim(elapsed(endedAt! - startedAt))
  if (kind === "http") {
    const { method, path } = input as { method: string; path: string }
    const code = Number(output)
    return `${method} ${path} ${(code >= 500 ? red : code >= 400 ? yellow : green)(String(code))} ${time}`
  }
  const again = attempt > 1 ? dim(` attempt ${attempt}`) : ""
  if (status === "completed") return `${green(status)} ${time}${again}`
  const label = status === "retrying" ? yellow("failed, will retry") : red(status)
  return `${label} ${time}${again}${error ? `\n         ${error.name}: ${error.message}` : ""}`
}
