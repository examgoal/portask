type Unit = "ms" | "s" | "m" | "h" | "d" | "w"

/** A length of time such as `"500ms"`, `"30s"`, `"5m"`, `"2h"`, `"3d"` or `"1w"`. */
export type Duration = `${number}${Unit}`

const UNIT_MS: Record<Unit, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
}

const PATTERN = /^(\d+(?:\.\d+)?)(ms|s|m|h|d|w)$/

export const isDuration = (value: unknown): value is Duration => typeof value === "string" && PATTERN.test(value)

/** Converts a {@link Duration} to milliseconds. Throws a `TypeError` on malformed input. */
export function durationToMs(duration: Duration): number {
  const match = PATTERN.exec(duration)
  if (!match) {
    throw new TypeError(
      `Invalid duration "${String(duration)}". Use a number and a unit, for example "30s", "5m", "2h" or "3d".`,
    )
  }
  return Math.round(Number(match[1]) * UNIT_MS[match[2] as Unit])
}

/** Renders milliseconds for people: `90000` becomes `"1m 30s"`. */
export function formatMs(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`
  const parts: string[] = []
  let rest = Math.round(ms / 1_000)
  for (const [unit, size] of [
    ["d", 86_400],
    ["h", 3_600],
    ["m", 60],
    ["s", 1],
  ] as const) {
    const count = Math.floor(rest / size)
    if (count > 0) parts.push(`${count}${unit}`)
    rest -= count * size
  }
  return parts.slice(0, 2).join(" ")
}
