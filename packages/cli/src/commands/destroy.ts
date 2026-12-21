import { UserError } from "../errors.ts"
import { loadProject } from "../project.ts"
import { confirm, dim, print } from "../ui.ts"
import { command } from "./command.ts"
import { printDone, printPlan } from "./deploy.ts"

export const destroy = command({
  usage: "destroy --stage <name>",
  summary: "Delete everything that was deployed for a stage",
  flags: {
    stage: { type: "string", value: "name", about: "The stage to delete" },
    region: { type: "string", value: "name", about: "AWS region. Default: the one your AWS setup uses" },
    "dry-run": { type: "boolean", about: "Show what would be deleted, and delete nothing" },
    yes: { type: "boolean", about: "Don't ask first" },
  },
  async run(_, { stage, region, "dry-run": dryRun, yes }) {
    if (stage === undefined) throw new UserError("Which stage? Usage: portask destroy --stage <name>")
    const { config } = await loadProject()
    const { createClients, planDestroy } = await import("@portask/aws/deploy")
    const plan = await planDestroy({ target: { app: config.app, stage }, clients: await createClients(region) })
    if (plan.changes.length === 0)
      return print(`Nothing is deployed for ${config.app}/${stage} in ${plan.location.region}`)
    printPlan(plan)
    if (dryRun) return print(dim("\nDry run: nothing was changed"))
    if (
      !yes &&
      !(await confirm("\nDelete all of this? Unfinished runs stop. Their history and all waiting messages are lost."))
    ) {
      print("Nothing was changed")
      return 1
    }
    print()
    await plan.apply(printDone)
    print(dim(`\nLogs stay in CloudWatch, in the groups that start with /aws/lambda/${config.app}_${stage}_`))
  },
})
