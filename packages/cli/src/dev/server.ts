import { readFile } from "node:fs/promises"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import path from "node:path"
import { type AnyEvent, type AnyFunction, PortaskError } from "portask"
import { decode, type Json, parse, type SerializedError, serializeError } from "portask/adapter"
import type { LocalRuntime, LocalStore } from "portask/local"

export const HOST = "127.0.0.1"
const MAX_BODY_BYTES = 2_000_000
const RUNS_SHOWN = 200
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
}

export interface ScheduleSummary {
  cron: string
  timezone: string
  nextAt?: number
}

export interface TaskSummary {
  id: string
  takesInput: boolean
  schedule?: ScheduleSummary
}

export interface FunctionSummary {
  id: string
  kind: AnyFunction["kind"]
  takesInput: boolean
  /** Of an `http` function. */
  route?: string
  /** The id of the topic that a subscriber listens to. */
  topic?: string
  /** The type of platform event that starts it, such as `s3`. */
  event?: string
  schedule?: ScheduleSummary
}

/** What the dashboard shows apart from a single run. */
export interface Overview {
  app: string
  tasks: TaskSummary[]
  functions: FunctionSummary[]
  /** Ids of all topics. */
  topics: string[]
  /** Where the `http` functions are served. */
  apiUrl?: string
  /** Set while the task files don't build. The last working version stays loaded. */
  loadError?: string
}

export interface DevServerDeps {
  runtime: LocalRuntime
  store: LocalStore
  overview: () => Overview
  events: () => readonly AnyEvent[]
  /** Folder with the built dashboard. */
  assets: string
}

export interface DevHttpServer {
  url: string
  /** Tells open dashboards that a run or function changed, or everything when there is no id. */
  notify(id?: string): void
  close(): Promise<void>
}

export async function startServer(deps: DevServerDeps, port: number, strictPort: boolean): Promise<DevHttpServer> {
  const listeners = new Set<ServerResponse>()
  const changed = new Set<string>()
  let timer: NodeJS.Timeout | undefined

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => sendError(response, error))
  })

  /** A run whose task code is suspended until a sleep, retry, event or child run is done. */
  const isWaiting = (runId: string): boolean => {
    if (deps.store.getRun(runId)?.status !== "running") return false
    const operations = deps.store.getOperations(runId)
    return (
      operations.some(({ status }) => status === "waiting") &&
      !operations.some(({ status, type }) => status === "running" && type === "step")
    )
  }

  // Forms in the dashboard send `check`, so that a typo shows up in the form instead of failing a run.
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!isLocal(request))
      return send(response, 403, { error: { name: "Error", message: "Only local requests are allowed" } })
    const url = new URL(request.url ?? "/", `http://${HOST}`)
    const route = `${request.method} ${url.pathname}`
    const { runtime, store, overview, assets } = deps
    switch (route) {
      case "GET /api/overview":
        return ok(response, overview())
      case "GET /api/runs":
        return ok(
          response,
          store
            .listRuns({
              ...(url.searchParams.get("task") && { taskId: url.searchParams.get("task")! }),
              limit: RUNS_SHOWN,
            })
            .map(({ payload, output, ...run }) => ({ ...run, waiting: isWaiting(run.id) })),
        )
      case "GET /api/run": {
        const id = url.searchParams.get("id") ?? ""
        await runtime.get(id)
        const run = { ...store.getRun(id), waiting: isWaiting(id) }
        return ok(response, { run, operations: store.getOperations(id), logs: store.getLogs(id) })
      }
      case "GET /api/record":
        return ok(response, await runtime.get(url.searchParams.get("id") ?? ""))
      case "GET /api/changes":
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" })
        response.write("retry: 1000\n\n")
        listeners.add(response)
        response.on("close", () => listeners.delete(response))
        return
      case "POST /api/start": {
        const { taskId, payload, idempotencyKey, check } = await readBody(request)
        const schema = runtime.tasks.find((task) => task.id === taskId)?.input
        // The input of a scheduled run comes from the task's schedule.
        if (check && schema && !payload.scheduledAt) {
          await parse(schema, decodeOptional(payload.input), `input for task "${taskId}"`)
        }
        return ok(response, await runtime.start({ taskId, payload, ...(idempotencyKey && { idempotencyKey }) }))
      }
      case "GET /api/calls": {
        const id = url.searchParams.get("function")
        return ok(
          response,
          runtime.functions.calls.filter(({ functionId }) => !id || functionId === id),
        )
      }
      case "POST /api/publish": {
        const { topicId, message, check } = await readBody(request)
        const schema = check && runtime.functions.topics.find(({ id }) => id === topicId)?.schema
        if (schema) await parse(schema, decodeOptional(message), `message for topic "${topicId}"`)
        return ok(response, await runtime.publish({ topicId, message: message ?? null }))
      }
      case "POST /api/send": {
        const { queueId, message, delaySeconds, check } = await readBody(request)
        const queue = runtime.functions.functions.find(({ id }) => id === queueId)
        if (check && queue?.kind === "queue") {
          await parse(queue.schema, decodeOptional(message), `message for queue "${queueId}"`)
        }
        return ok(response, await runtime.send({ queueId, message: message ?? null, delaySeconds }))
      }
      case "POST /api/call": {
        const { functionId, payload } = await readBody(request)
        return ok(response, await runtime.call({ functionId, payload }))
      }
      // Lets the dashboard try an endpoint without needing CORS on it.
      case "POST /api/request": {
        const { method, path: target, body } = await readBody(request)
        const base = overview().apiUrl ?? `http://${HOST}`
        const answer = await runtime.functions.fetch(
          new Request(new URL(target, base), {
            method,
            ...(body !== undefined && { body, headers: { "content-type": "application/json" } }),
          }),
        )
        return ok(response, {
          status: answer.status,
          type: answer.headers.get("content-type"),
          body: await answer.text(),
        })
      }
      case "POST /api/cancel":
        return ok(response, await runtime.cancel((await readBody(request)).runId))
      case "POST /api/events/complete": {
        const { token, payload, check } = await readBody(request)
        const id = store.findOperationByToken(token)?.eventId
        const event = deps.events().find((candidate) => candidate.id === id)
        if (check && event) await parse(event.schema, decodeOptional(payload), `payload for event "${id}"`)
        return ok(response, await runtime.completeEvent(token, payload ?? null))
      }
      case "POST /api/events/fail": {
        const { token, error } = await readBody(request)
        return ok(response, await runtime.failEvent(token, error as SerializedError))
      }
    }
    if (request.method !== "GET" || url.pathname.startsWith("/api/")) {
      return send(response, 404, { error: { name: "NotFoundError", message: `No route ${route}` } })
    }
    await sendAsset(response, assets, url.pathname)
  }

  const address = await listen(server, port, strictPort)
  return {
    url: `http://${HOST}:${address}`,
    notify(id = "*") {
      changed.add(id)
      // Steps can finish in bursts, so changes are sent a few times a second at most.
      timer ??= setTimeout(() => {
        const message = `data: ${JSON.stringify([...changed])}\n\n`
        changed.clear()
        timer = undefined
        for (const listener of listeners) listener.write(message)
      }, 100)
    },
    async close() {
      clearTimeout(timer)
      for (const listener of listeners) listener.end()
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

/**
 * Other websites must not reach this server through the user's browser. Checking `Host` stops DNS
 * rebinding, and checking `Origin` and the content type stops cross-site requests.
 */
function isLocal({ headers, method }: IncomingMessage): boolean {
  const isLocalHost = (host: string | undefined) => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host ?? "")
  if (!isLocalHost(headers.host)) return false
  if (headers.origin && !(URL.canParse(headers.origin) && isLocalHost(new URL(headers.origin).host))) return false
  return method === "GET" || headers["content-type"]?.split(";")[0] === "application/json"
}

async function readBody(request: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new PortaskError("The request is too large")
    chunks.push(chunk)
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString())
    if (typeof body === "object" && body !== null) return body
  } catch {}
  throw new PortaskError("The request body must be a JSON object")
}

async function sendAsset(response: ServerResponse, root: string, pathname: string): Promise<void> {
  const file = path.join(root, path.normalize(pathname === "/" ? "/index.html" : pathname))
  const content = file.startsWith(root + path.sep) ? await readFile(file).catch(() => undefined) : undefined
  if (!content) return send(response, 404, { error: { name: "NotFoundError", message: "Not found" } })
  response.writeHead(200, {
    "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
    "content-security-policy":
      "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
    "cache-control": "no-cache",
  })
  response.end(content)
}

/** Leaving a value out means `undefined`, which is not the same as sending `null`. */
const decodeOptional = (json: Json | undefined): unknown => (json === undefined ? undefined : decode(json))

const ok = (response: ServerResponse, data: unknown): void => send(response, 200, { data: data ?? null })

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
  response.end(JSON.stringify(body))
}

function sendError(response: ServerResponse, error: unknown): void {
  const { stack: _, ...serialized } = serializeError(error)
  if (response.headersSent) response.end()
  else send(response, serialized.name === "NotFoundError" ? 404 : 400, { error: serialized })
}

/** Listens on the port, or on the next free one if it is taken. */
export async function listen(server: Server, port: number, strict: boolean): Promise<number> {
  for (let candidate = port; ; candidate++) {
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject)
        server.listen(candidate, HOST, () => {
          server.off("error", reject)
          resolve()
        })
      })
      return (server.address() as { port: number }).port
    } catch (error) {
      const taken = (error as NodeJS.ErrnoException).code === "EADDRINUSE"
      if (!taken || strict || candidate - port >= 20) {
        throw taken ? new PortaskError(`Port ${candidate} is already in use`) : error
      }
    }
  }
}
