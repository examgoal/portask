import type { Change, Plan } from "@portask/aws/deploy"
import { UserError } from "../errors.ts"
import { loadDefinitions, loadProject, type Project } from "../project.ts"
import { columns, confirm, cyan, dim, green, print, red, strong, yellow } from "../ui.ts"
import { command } from "./command.ts"

export const deploy = command({
  usage: "deploy",
  summary: "Deploy your tasks and functions to AWS",
  flags: {
    stage: { type: "string", value: "name", about: "Which copy of the app to deploy. Default: dev" },
    region: { type: "string", value: "name", about: "AWS region. Default: the one your AWS setup uses" },
    "dry-run": { type: "boolean", about: "Show what would change, and change nothing" },
    prune: { type: "boolean", about: "Also delete what is deployed but no longer in the project" },
    yes: { type: "boolean", about: "Don't ask before deleting" },
  },
  async run(_, values) {
    const project = await loadProject()
    const { tasks, functions, topics } = await loadDefinitions(project)
    const environment = readEnvironment(project)
    const { createClients, planDeploy } = await import("@portask/aws/deploy")
    const target = { app: project.config.app, stage: values.stage ?? "dev" }
    const plan = await planDeploy({
      target,
      root: project.root,
      tasks,
      functions,
      topics,
      ...(project.config.http && { http: project.config.http }),
      environment,
      ...(project.config.platform?.aws && { defaults: project.config.platform.aws }),
      prune: values.prune ?? false,
      clients: await createClients(values.region),
    })
    printPlan(plan)

    const work = plan.changes.filter(({ action }) => action !== "keep")
    if (plan.orphans.length > 0) {
      print(yellow(`\nNo longer in the project but still deployed: ${plan.orphans.join(", ")}`))
      print(dim("Delete them with --prune once they have nothing left to do."))
    }
    if (work.length === 0) {
      print("\nEverything is up to date")
      if (plan.url) print(`Your http functions are at ${cyan(plan.url)}`)
      return
    }
    if (values["dry-run"]) return print(dim("\nDry run: nothing was changed"))

    const doomed = work.filter(({ action, kind }) => action === "delete" && CANT_COME_BACK.has(kind))
    if (doomed.length > 0 && !values.yes && !(await confirm(`\nDelete ${doomed.map(nameOf).join(", ")}?`))) {
      print("Nothing was changed")
      return 1
    }
    print()
    await plan.apply(printDone)
    const { region } = plan.location
    print(`\n${green("Deployed.")} Connect with ${cyan(`aws(${JSON.stringify({ ...target, region })})`)}`)
    if (plan.url) print(`Your http functions are at ${cyan(plan.url)}`)
  },
})

/** What takes something with it: unfinished runs, waiting messages or an address. */
const CANT_COME_BACK = new Set<Change["kind"]>(["task", "function", "queue", "topic", "api"])

const nameOf = ({ kind, name }: Change): string => `${kind} ${name}`

/** The variables that the config wants copied, all of which have to be set. */
function readEnvironment({ config }: Project): Record<string, string> {
  const names = config.env ?? []
  const missing = names.filter((name) => process.env[name] === undefined)
  if (missing.length > 0) {
    throw new UserError(
      `Set ${missing.join(", ")} in your shell or in .env. The config's "env" lists them for what you deploy.`,
    )
  }
  return Object.fromEntries(names.map((name) => [name, process.env[name]!]))
}

const ACTIONS = { create: green, update: yellow, delete: red, keep: dim }

const describe = ({ action, kind, name, note }: Change): string[] => [
  `  ${ACTIONS[action](action)}`,
  kind,
  name,
  dim(note ?? ""),
]

export function printPlan({ target, location, changes }: Plan): void {
  print(`${strong(`${target.app}/${target.stage}`)} ${dim(`${location.region}, account ${location.account}`)}\n`)
  if (changes.length > 0) print(columns(changes.map(describe)))
}

export const printDone = ({ action, kind, name }: Change): void =>
  print(`${green("✓")} ${action === "delete" ? "deleted" : `${action}d`} ${kind} ${name}`)
