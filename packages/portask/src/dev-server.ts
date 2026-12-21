import type { ClientTransport, RunRecord } from "./client.ts"
import { deserializeError, PortaskError, type SerializedError } from "./errors.ts"

export const DEFAULT_DEV_PORT = 4400

export interface DevServerOptions {
  /** Default: the `PORTASK_DEV_URL` environment variable, or `http://127.0.0.1:4400`. */
  url?: string
}

/** Connects a client to tasks running under `portask dev`. */
export function devServer(options: DevServerOptions = {}): ClientTransport {
  const url = options.url ?? process.env.PORTASK_DEV_URL ?? `http://127.0.0.1:${DEFAULT_DEV_PORT}`

  async function request<T>(path: string, body?: unknown): Promise<T> {
    let response: Response
    try {
      response = await fetch(new URL(path, url), {
        ...(body !== undefined && {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      })
    } catch (cause) {
      throw new PortaskError(`Can't reach the dev server at ${url}. Is "portask dev" running?`, { cause })
    }
    const result = (await response.json()) as { data: T } | { error: SerializedError }
    if ("error" in result) throw deserializeError(result.error)
    return result.data
  }

  return {
    start: (start) => request("/api/start", start),
    async get(runId) {
      const run = await request<Omit<RunRecord, "startedAt" | "endedAt"> & { startedAt: string; endedAt?: string }>(
        `/api/record?id=${encodeURIComponent(runId)}`,
      )
      const { startedAt, endedAt, ...rest } = run
      return { ...rest, startedAt: new Date(startedAt), ...(endedAt && { endedAt: new Date(endedAt) }) }
    },
    cancel: (runId) => request("/api/cancel", { runId }),
    completeEvent: (token, payload) => request("/api/events/complete", { token, payload }),
    failEvent: (token, error) => request("/api/events/fail", { token, error }),
    publish: (message) => request("/api/publish", message),
    send: (message) => request("/api/send", message),
    call: (call) => request("/api/call", call),
  }
}
