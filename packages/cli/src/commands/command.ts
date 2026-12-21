import { type ParseArgsOptionDescriptor, parseArgs } from "node:util"
import { UserError } from "../errors.ts"
import { columns, dim, print, strong } from "../ui.ts"

interface Flag extends ParseArgsOptionDescriptor {
  about: string
  /** Name of the flag's value in the help text. */
  value?: string
}
type Flags = Record<string, Flag>
type Values<F extends Flags> = { [K in keyof F]?: F[K]["type"] extends "boolean" ? boolean : string }

export interface Command {
  usage: string
  summary: string
  /** Returns the exit code, or nothing for 0. */
  run(argv: string[]): Promise<number | void>
}

export function command<const F extends Flags>(definition: {
  usage: string
  summary: string
  /** How many arguments without a `--name` it takes. */
  maxArgs?: number
  flags: F
  run(args: string[], values: Values<F>): Promise<number | void>
}): Command {
  const { usage, summary, maxArgs = 0, flags, run } = definition
  return {
    usage,
    summary,
    async run(argv) {
      if (argv.includes("--help") || argv.includes("-h")) {
        print(`${strong(`portask ${usage}`)}\n${summary}`)
        if (Object.keys(flags).length > 0) print(`\n${describeFlags(flags)}`)
        return 0
      }
      const { positionals, values } = parse(argv, flags)
      if (positionals.length > maxArgs) {
        throw new UserError(`Unexpected argument "${positionals[maxArgs]}". Usage: portask ${usage}`)
      }
      return run(positionals, values as Values<F>)
    },
  }
}

function parse(args: string[], options: Flags) {
  try {
    return parseArgs({ args, options, allowPositionals: true })
  } catch (error) {
    throw new UserError((error as Error).message)
  }
}

const describeFlags = (flags: Flags): string =>
  columns(
    Object.entries(flags).map(([name, { value, about }]) => [`  --${name}${value ? ` <${value}>` : ""}`, dim(about)]),
  )

/** Where a command looks for runs: the dev server, or AWS when a stage is given. */
export const targetFlags = {
  stage: { type: "string", value: "name", about: "Use this stage on AWS instead of the dev server" },
  region: { type: "string", value: "name", about: "AWS region. Default: the one your AWS setup uses" },
} as const satisfies Flags

export const jsonFlag = {
  json: { type: "boolean", about: "Print JSON, for scripts" },
} as const satisfies Flags

export function wholeNumber(name: string, value: string | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback
  const number = Number(value)
  if (!Number.isInteger(number) || number < 1 || number > max) {
    throw new UserError(`--${name} must be a whole number from 1 to ${max}, got "${value}"`)
  }
  return number
}
