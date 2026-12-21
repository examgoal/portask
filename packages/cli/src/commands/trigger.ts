import { inspect } from "node:util"
import {
  type AnyFn,
  type AnyQueue,
  type AnyTask,
  type AnyTopic,
  type Client,
  createClient,
  type Run,
  type RunHandle,
} from "portask"
import { encode, serializeError } from "portask/adapter"
import { UserError } from "../errors.ts"
import { loadDefinitions, loadProject } from "../project.ts"
import { dim, green, print, red } from "../ui.ts"
import { command, jsonFlag, targetFlags } from "./command.ts"
import { connect } from "./connect.ts"

export const trigger = command({
  usage: "trigger <id> [input]",
  summary: "Start a task, call a function, or send a message to a queue or topic. The input is JSON",
  maxArgs: 2,
  flags: {
    ...targetFlags,
    key: { type: "string", value: "text", about: "For a task. The same key never starts a second run" },
    wait: { type: "boolean", about: "For a task. Wait for the run to finish and print its output" },
    delay: { type: "string", value: "time", about: "For a queue. Hold the message back, for example 30s" },
    ...jsonFlag,
  },
  async run([id, json], values) {
    if (id === undefined) throw new UserError("Trigger what? Usage: portask trigger <id> [input]")
    const project = await loadProject()
    const { tasks, functions, topics } = await loadDefinitions(project)
    const input = json === undefined ? undefined : parseJson(json)
    const connected = async () => createClient(await connect(project, values)) as unknown as LooseClient
    const only = (kind: string, ...names: ("key" | "wait" | "delay")[]) => {
      const wrong = (["key", "wait", "delay"] as const).find((name) => values[name] && !names.includes(name))
      if (wrong) throw new UserError(`--${wrong} doesn't apply to "${id}", which is a ${kind}`)
    }

    const topic = topics.find((topic) => topic.id === id)
    const fn = functions.find(({ fn }) => fn.id === id)?.fn
    if (topic) {
      only("topic")
      await (await connected()).publish(topic, input)
      print(values.json ? "{}" : `Published to ${id}`)
      return
    }
    switch (fn?.kind) {
      case "http":
        throw new UserError(`"${id}" answers requests to ${fn.route}. Call its address instead, for example with curl.`)
      case "subscriber":
        throw new UserError(`"${id}" gets the messages of a topic. Run "portask trigger ${fn.topic.id}" instead.`)
      case "queue":
        only("queue", "delay")
        await (await connected()).send(fn, input, values.delay === undefined ? {} : { delay: values.delay })
        print(values.json ? "{}" : `Sent to ${id}`)
        return
      case "fn": {
        only("function")
        const output = await (await connected()).call(fn, input)
        if (values.json) print(JSON.stringify({ output: output === undefined ? null : encode(output) }, null, 2))
        else if (output !== undefined) print(inspect(output, { depth: null }))
        return
      }
    }

    const task = tasks.find(({ task }) => task.id === id)?.task
    if (!task) {
      const known = [
        ...tasks.map(({ task }) => task.id),
        ...functions.map(({ fn }) => fn.id),
        ...topics.map(({ id }) => id),
      ]
      throw new UserError(`There is no "${id}" in this project. It has: ${known.join(", ")}`)
    }
    only("task", "key", "wait")
    const client = await connected()
    const run = await client.trigger(task, input, values.key === undefined ? {} : { idempotencyKey: values.key })
    if (!values.json) print(`Started ${run.id}`)
    else if (!values.wait) print(JSON.stringify(run, null, 2))
    if (!values.wait) return
    const finished = await client.runs.wait(run, { timeout: "1d" })
    if (!values.json) return printOutcome(finished)
    print(runToJson(finished))
    return finished.status === "completed" ? 0 : 1
  },
})

/** The types of what is triggered aren't known here. The client checks values against their schemas. */
interface LooseClient extends Pick<Client<unknown>, "runs"> {
  trigger(task: AnyTask, input: unknown, options: object): Promise<RunHandle>
  publish(topic: AnyTopic, message: unknown): Promise<void>
  send(queue: AnyQueue, message: unknown, options: object): Promise<void>
  call(fn: AnyFn, input: unknown): Promise<unknown>
}

/** Dates, maps and other values JSON doesn't have are written the way portask stores them. */
export function runToJson(run: Run): string {
  const output = run.status === "completed" && run.output !== undefined && { output: encode(run.output) }
  const error = "error" in run && run.error && { error: serializeError(run.error) }
  return JSON.stringify({ ...run, ...output, ...error }, null, 2)
}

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
