import { createClient, type RunStatus } from "portask"
import { findDevServer } from "../dev/index.ts"
import { UserError } from "../errors.ts"
import { loadDefinitions, loadProject, type Project } from "../project.ts"
import { columns, dim, elapsed, green, print, red, yellow } from "../ui.ts"
import { command, jsonFlag, targetFlags, wholeNumber } from "./command.ts"
import { connect } from "./connect.ts"
import { printOutcome, runToJson } from "./trigger.ts"

interface Row {
  id: string
  taskId: string
  status: RunStatus
  startedAt: number
  endedAt?: number
}

export const runs = command({
  usage: "runs [run-id]",
  summary: "List recent runs, or show or cancel one",
  maxArgs: 1,
  flags: {
    ...targetFlags,
    task: { type: "string", value: "id", about: "Only runs of this task" },
    limit: { type: "string", value: "number", about: "How many to list. Default: 20" },
    cancel: { type: "boolean", about: "Cancel the given run" },
    ...jsonFlag,
  },
  async run([id], values) {
    const project = await loadProject()
    if (id !== undefined) {
      const client = createClient(await connect(project, values))
      if (values.cancel) await client.runs.cancel(id)
      const run = await client.runs.get(id)
      if (values.json) return print(runToJson(run))
      print(`${run.taskId} ${dim(`started ${run.startedAt.toLocaleString()}`)}`)
      printOutcome(run)
      return
    }
    if (values.cancel) throw new UserError("Which run? Usage: portask runs <run-id> --cancel")

    const limit = wholeNumber("limit", values.limit, 20, 200)
    const rows = values.stage
      ? await listDeployed(project, values.stage, values.region, values.task, limit)
      : await listLocal(project, values.task)
    if (values.json) {
      const shown = rows.slice(0, limit).map(({ id, taskId, status, startedAt, endedAt }) => ({
        id,
        taskId,
        status,
        startedAt: new Date(startedAt),
        ...(endedAt !== undefined && { endedAt: new Date(endedAt) }),
      }))
      return print(JSON.stringify(shown, null, 2))
    }
    if (rows.length === 0) return print("No runs yet")
    print(
      columns(
        rows
          .slice(0, limit)
          .map((run) => [
            (run.status === "completed" ? green : run.status === "running" ? yellow : red)(run.status),
            run.taskId,
            run.id,
            dim(new Date(run.startedAt).toLocaleString()),
            dim(run.endedAt === undefined ? "" : elapsed(run.endedAt - run.startedAt)),
          ]),
      ),
    )
  },
})

async function listLocal(project: Project, task: string | undefined): Promise<Row[]> {
  const url = new URL("/api/runs", await findDevServer(project))
  if (task) url.searchParams.set("task", task)
  return ((await (await fetch(url)).json()) as { data: Row[] }).data
}

async function listDeployed(
  project: Project,
  stage: string,
  region: string | undefined,
  task: string | undefined,
  limit: number,
): Promise<Row[]> {
  const { listRuns } = await import("@portask/aws")
  const target = { app: project.config.app, stage, ...(region && { region }) }
  const ids = task ? [task] : (await loadDefinitions(project)).tasks.map((found) => found.task.id)
  // Tasks that are in the project but not deployed yet have no runs.
  const lists = await Promise.all(
    ids.map((id) =>
      listRuns(target, id, limit).catch((error) => {
        if (!task && error.name === "NotFoundError") return []
        throw error
      }),
    ),
  )
  return lists
    .flat()
    .map(({ startedAt, endedAt, ...run }) => ({
      ...run,
      startedAt: startedAt.getTime(),
      ...(endedAt && { endedAt: endedAt.getTime() }),
    }))
    .sort((a, b) => b.startedAt - a.startedAt)
}
