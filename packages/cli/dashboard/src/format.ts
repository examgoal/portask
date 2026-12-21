import type { Json, OperationRecord } from "./api.ts"

export function duration(ms: number): string {
  if (ms < 1_000) return `${Math.max(0, Math.round(ms))}ms`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`
  const units = [
    ["d", 86_400_000],
    ["h", 3_600_000],
    ["m", 60_000],
    ["s", 1_000],
  ] as const
  const parts: string[] = []
  for (const [unit, size] of units) {
    const count = Math.floor(ms / size)
    if (count) parts.push(`${count}${unit}`)
    ms -= count * size
  }
  return parts.slice(0, 2).join(" ")
}

export const ago = (time: number, now: number): string =>
  now - time < 1_000 ? "just now" : `${duration(roundUnit(now - time))} ago`

const roundUnit = (ms: number) => (ms < 60_000 ? Math.floor(ms / 1_000) * 1_000 : ms)

export const clock = (time: number): string =>
  new Date(time).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })

/** Shows stored values the way they looked in the task, without portask's type tags. */
export function pretty(json: Json | undefined): string {
  if (json === undefined) return "undefined"
  const readable = readableValue(json)
  return typeof readable === "string" ? readable : (JSON.stringify(readable, null, 2) ?? "undefined")
}

function readableValue(json: Json): unknown {
  if (Array.isArray(json)) return json.map(readableValue)
  if (json === null || typeof json !== "object") return json
  const v = json.v as any
  switch (json.$portask) {
    case undefined:
      return Object.fromEntries(Object.entries(json).map(([key, value]) => [key, readableValue(value)]))
    case "undefined":
      return "undefined"
    case "bigint":
      return `${v}n`
    case "map":
      return { Map: v.map(([key, value]: [Json, Json]) => [readableValue(key), readableValue(value)]) }
    case "set":
      return { Set: v.map(readableValue) }
    case "bytes":
      return `<${Math.floor((v.length * 3) / 4)} bytes>`
    case "object":
      return Object.fromEntries(Object.entries(v).map(([key, value]) => [key, readableValue(value as Json)]))
    default:
      return v
  }
}

export interface OperationNode extends OperationRecord {
  children: OperationNode[]
}

/** Nests operations under the fan-out branch they ran in. */
export function toTree(operations: OperationRecord[]): OperationNode[] {
  const nodes = new Map(
    operations.map((operation) => [operation.id, { ...operation, children: [] as OperationNode[] }]),
  )
  const roots: OperationNode[] = []
  for (const node of nodes.values()) (nodes.get(node.parentId)?.children ?? roots).push(node)
  const sort = (list: OperationNode[]) => {
    list.sort((a, b) => a.index - b.index)
    for (const { children } of list) sort(children)
  }
  sort(roots)
  return roots
}
