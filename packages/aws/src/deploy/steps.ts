import { PortaskError } from "portask"

export type Action = "create" | "update" | "delete" | "keep"

export interface Change {
  action: Action
  kind:
    | "role"
    | "task"
    | "function"
    | "schedule"
    | "api"
    | "route"
    | "topic"
    | "subscription"
    | "queue"
    | "queue trigger"
    | "rule"
  name: string
  note?: string
}

export interface Step {
  change: Change
  run?: () => Promise<void>
}

/** The plan for one AWS service. */
export interface Part {
  /** What functions need to be there when they go live. */
  resources: Step[]
  /** What calls functions, so it has to come after them. */
  connections: Step[]
  /** Connections that the project no longer has. They would keep calling old code, so they always go. */
  disconnections: Step[]
  /** Resources that the project no longer has. They can hold data, so they only go when asked. */
  leftovers: Step[]
}

/**
 * Runs a few steps at a time. After a failure nothing new starts, and the error names every step that
 * failed. What is done stays done, so running the deploy again continues from there.
 */
export async function runSteps(steps: readonly Step[], onDone?: (change: Change) => void, limit = 4): Promise<void> {
  const failures: { change: Change; error: Error }[] = []
  const run = async ({ change, run }: Step) => {
    if (!run || failures.length > 0) return
    try {
      await run()
    } catch (error) {
      failures.push({ change, error: error as Error })
      return
    }
    onDone?.(change)
  }
  await mapLimit(steps, run, limit)
  if (failures.length === 0) return
  const lines = failures.map(({ change: { action, kind, name }, error }) => {
    const reason = error instanceof PortaskError ? error.message : `AWS: ${error.name}: ${error.message}`
    return `Could not ${action} ${kind} ${name}. ${reason}`
  })
  throw new PortaskError(lines.join("\n"), { cause: failures[0]!.error })
}

/**
 * Lambda and IAM throttle bursts of management calls, so only a few run at once. After a failure
 * nothing new starts, and it is thrown once the calls in progress are done.
 */
export async function mapLimit<T, R>(items: readonly T[], run: (item: T) => Promise<R>, limit = 4): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      try {
        results[index] = await run(items[index]!)
      } catch (error) {
        next = items.length
        throw error
      }
    }
  }
  const workers = await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, worker))
  const failed = workers.find((outcome) => outcome.status === "rejected")
  if (failed) throw failed.reason
  return results
}

/** Collects every page of a list. */
export async function allPages<T>(
  read: (token: string | undefined) => Promise<{ items: T[] | undefined; next: string | undefined }>,
): Promise<T[]> {
  const all: T[] = []
  let token: string | undefined
  do {
    const { items, next } = await read(token)
    all.push(...(items ?? []))
    token = next
  } while (token)
  return all
}

const MISSING = new Set([
  "ResourceNotFoundException",
  "NoSuchEntityException",
  "NoSuchEntity",
  "NotFoundException",
  "QueueDoesNotExist",
  "AWS.SimpleQueueService.NonExistentQueue",
])

export async function orMissing<T>(request: Promise<T>): Promise<T | undefined> {
  try {
    return await request
  } catch (error) {
    if (MISSING.has((error as Error).name)) return undefined
    throw error
  }
}

/**
 * Reads from a service that the project may not use. A deploy of only tasks then works without any
 * access to it.
 */
export async function ifAllowed<T>(needed: boolean, read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read()
  } catch (error) {
    const denied = /AccessDenied|AuthorizationError|UnauthorizedOperation|Forbidden/.test((error as Error).name)
    if (denied && !needed) return fallback
    throw error
  }
}

/** Compares JSON texts, whatever the order of their keys and lists, which AWS changes between reads. */
export function sameJson(actual: string | undefined, expected: string): boolean {
  if (!actual) return false
  const unordered = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map((item) => JSON.stringify(unordered(item))).sort()
    if (typeof value !== "object" || value === null) return value
    return Object.entries(value)
      .map(([key, item]) => JSON.stringify([key, unordered(item)]))
      .sort()
  }
  try {
    const [a, b] = [actual, expected].map((text) => JSON.stringify(unordered(JSON.parse(text))))
    return a === b
  } catch {
    return false
  }
}
