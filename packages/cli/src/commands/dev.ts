import { inspect } from "node:util"
import { DEFAULT_DEV_PORT } from "portask"
import type { LogLine, RunState } from "portask/local"
import { startDev } from "../dev/index.ts"
import { type LoadedTasks, loadProject } from "../project.ts"
import { columns, cyan, dim, elapsed, fail, green, print, red, strong, yellow } from "../ui.ts"
import { command, wholeNumber } from "./command.ts"

export const dev = command({
  usage: "dev",
  summary: "Run your tasks on this machine, with a dashboard",
  flags: {
    port: {
      type: "string",
      value: "number",
      about: `Port to listen on. Default: ${DEFAULT_DEV_PORT}, or the next free one`,
    },
    "no-schedules": { type: "boolean", about: "Don't start scheduled tasks" },
  },
  async run(_, values) {
    const project = await loadProject()
    const port = wholeNumber("port", values.port, DEFAULT_DEV_PORT, 65_535)
    const taskOf = new Map<string, string>()
    let loaded: LoadedTasks | undefined

    // A stray error in a task's background work must not take the server down with it.
    process.on("uncaughtException", (error) => fail(`Uncaught error in a task: ${error?.stack ?? error}`))
    process.on("unhandledRejection", (error) => fail(`Unhandled rejection in a task: ${inspect(error)}`))

    const session = await startDev({
      project,
      port,
      strictPort: values.port !== undefined,
      schedules: !values["no-schedules"],
      onRun(run) {
        if (run.status === "running") taskOf.set(run.id, run.taskId)
        else taskOf.delete(run.id)
        print(`${stamp(run.endedAt ?? Date.now())} ${strong(run.taskId)} ${describeRun(run)}`)
      },
      onLog(line) {
        const task = taskOf.get(line.runId) ?? ""
        const data =
          line.data && Object.keys(line.data).length > 0 ? ` ${dim(inspect(line.data, { breakLength: Infinity }))}` : ""
        print(`${stamp(line.at)} ${strong(task)} ${LEVELS[line.level](line.level)} ${line.message}${data}`)
      },
      onLoad(tasks) {
        if (loaded) print(`${stamp(Date.now())} ${dim("reloaded the tasks")}`)
        loaded = tasks
      },
      onStale: (file) => print(`${stamp(Date.now())} ${yellow(`${file} changed. Restart portask dev to use it.`)}`),
      onLoadError: (error) =>
        fail(`Can't load the tasks, so the last working version keeps running.\n${error.message}`),
    })

    print(`\n${strong("portask dev")} ${project.config.app}\n`)
    print(
      columns([
        ["  Dashboard", cyan(session.url)],
        ["  Tasks", loaded!.tasks.map(({ task }) => task.id).join(", ")],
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

const LEVELS: Record<LogLine["level"], (text: string) => string> = { debug: dim, info: cyan, warn: yellow, error: red }

function describeRun(run: RunState): string {
  if (run.status === "running") return `${run.startedAt < sessionStart ? "resumed" : "started"} ${dim(run.id)}`
  const time = dim(elapsed((run.endedAt ?? run.startedAt) - run.startedAt))
  if (run.status === "completed") return `${green("completed")} ${time}`
  const reason = run.error && run.status !== "cancelled" ? `\n         ${run.error.name}: ${run.error.message}` : ""
  return `${red(run.status)} ${time}${reason}`
}
