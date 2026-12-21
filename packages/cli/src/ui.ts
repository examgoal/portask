import { createInterface } from "node:readline/promises"
import { stripVTControlCharacters } from "node:util"
import colors from "picocolors"
import { UserError } from "./errors.ts"

export const { bold: strong, dim, green, red, yellow, cyan } = colors

export const print = (text = ""): void => void process.stdout.write(`${text}\n`)
export const fail = (text: string): void => void process.stderr.write(`${red("error")} ${text}\n`)

/** Pads every cell but the last, so that columns line up. */
export function columns(rows: string[][]): string {
  const width = (cell: string) => stripVTControlCharacters(cell).length
  const widths: number[] = []
  for (const row of rows) {
    for (const [index, cell] of row.entries()) widths[index] = Math.max(widths[index] ?? 0, width(cell))
  }
  return rows
    .map((row) =>
      row
        .map((cell, index) => (index === row.length - 1 ? cell : cell + " ".repeat(widths[index]! - width(cell))))
        .join("  "),
    )
    .join("\n")
}

export function elapsed(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 60) return `${minutes}m ${Math.floor((ms % 60_000) / 1_000)}s`
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`
}

/** Asks before something that can't be undone. Scripts have to say yes up front. */
export async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) throw new UserError("This needs a confirmation. Pass --yes to go ahead without asking.")
  const readline = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return /^y(es)?$/i.test((await readline.question(`${question} ${dim("(y/N)")} `)).trim())
  } finally {
    readline.close()
  }
}
