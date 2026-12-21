#!/usr/bin/env node
// Runs before anything else loads: node:sqlite and fs.globSync print warnings when first used.
const emitWarning = process.emitWarning
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const [type] = rest
  const name = typeof type === "string" ? type : (type as { type?: string } | undefined)?.type
  if (name !== "ExperimentalWarning") Reflect.apply(emitWarning, process, [warning, ...rest])
}) as typeof process.emitWarning
process.setSourceMapsEnabled(true)

const { main } = await import("./main.ts")
process.exitCode = await main(process.argv.slice(2))

export {}
