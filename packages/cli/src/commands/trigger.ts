import { inspect } from "node:util"
import { createClient, type Run, type RunHandle } from "portask"
import { UserError } from "../errors.ts"
import { loadProject, loadTasks } from "../project.ts"
import { dim, green, print, red } from "../ui.ts"
import { command, targetFlags } from "./command.ts"
import { connect } from "./connect.ts"

export const trigger = command({
  usage: "trigger <task> [input]",
  summary: "Start a task. The input is JSON",
  maxArgs: 2,
  flags: {
    ...targetFlags,
    key: { type: "string", value: "text", about: "Idempotency key: the same key never starts a second run" },
    wait: { type: "boolean", about: "Wait for the run to finish and print its output" },
  },
  async run([id, json], values) {
    if (id === undefined) throw new UserError("Which task? Usage: portask trigger <task> [input]")
    const project = await loadProject()
    const { tasks } = await loadTasks(project)
    const found = tasks.find(({ task }) => task.id === id)
    if (!found) {
      throw new UserError(`There is no task "${id}". This project has: ${tasks.map(({ task }) => task.id).join(", ")}`)
    }
    const client = createClient(await connect(project, values))
    const options = values.key === undefined ? {} : { idempotencyKey: values.key }
    // The task's input type isn't known here. The client checks the value against its schema.
    const start = client.trigger as (...args: unknown[]) => Promise<RunHandle>
    const run = await start(found.task, json === undefined ? undefined : parseJson(json), options)
    print(`Started ${run.id}`)
    if (!values.wait) return
    return printOutcome(await client.runs.wait(run, { timeout: "1d" }))
  },
})

export function printOutcome(run: Run): number {
  if (run.status === "running") {
    print(run.status)
    return 0
  }
  if (run.status === "completed") {
    print(green(run.status))
    if (run.output !== undefined) print(inspect(run.output, { depth: null }))
    return 0
  }
  print(`${red(run.status)} ${run.error.name}: ${run.error.message}`)
  if (run.error.cause instanceof Error) print(dim(`caused by ${run.error.cause.name}: ${run.error.cause.message}`))
  return 1
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new UserError(`The input is not valid JSON: ${(error as Error).message}`)
  }
}
