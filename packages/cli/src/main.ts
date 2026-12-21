import { readFileSync } from "node:fs"
import { PortaskError } from "portask"
import type { Command } from "./commands/command.ts"
import { deploy } from "./commands/deploy.ts"
import { destroy } from "./commands/destroy.ts"
import { dev } from "./commands/dev.ts"
import { init } from "./commands/init.ts"
import { runs } from "./commands/runs.ts"
import { trigger } from "./commands/trigger.ts"
import { UserError } from "./errors.ts"
import { columns, dim, fail, print, strong } from "./ui.ts"

const commands: Record<string, Command> = { init, dev, trigger, runs, deploy, destroy }

/** Runs the command line and returns its exit code. */
export async function main(argv: string[]): Promise<number> {
  const [name, ...rest] = argv
  try {
    if (name === "--version" || name === "-v") {
      const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
      print(version)
      return 0
    }
    if (name === undefined || name === "--help" || name === "-h" || name === "help") {
      printHelp()
      return 0
    }
    const command = Object.hasOwn(commands, name) ? commands[name] : undefined
    if (!command) throw new UserError(`There is no command "${name}". Run "portask --help" to see them all.`)
    return (await command.run(rest)) ?? 0
  } catch (error) {
    fail(describe(error))
    return 1
  }
}

function printHelp(): void {
  print(`${strong("portask")} ${dim("typed durable tasks for TypeScript")}\n`)
  print(columns(Object.values(commands).map(({ usage, summary }) => [`  portask ${usage}`, dim(summary)])))
  print(`\nRun ${strong("portask <command> --help")} for a command's options.`)
}

/** Problems people can fix get a message. Anything else gets a stack trace, because it is a bug. */
function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  if (error.name === "CredentialsProviderError") {
    return "No AWS credentials found. Sign in with the AWS CLI, or set AWS_PROFILE or the AWS_* variables."
  }
  if (error.message === "Region is missing") return "No AWS region is set. Pass --region or set AWS_REGION."
  if (error instanceof UserError || error instanceof PortaskError) return error.message
  if ("$metadata" in error) return `AWS: ${error.name}: ${error.message}`
  return error.stack ?? String(error)
}
