import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { HttpConfig } from "portask"
import { CORS_METHODS, corsHeaders } from "portask/adapter"
import type { LocalFunctions } from "portask/local"
import { HOST, listen } from "./server.ts"

/** Lambda takes events of up to 6 MB. */
const MAX_BODY_BYTES = 6_000_000

export interface ApiServer {
  url: string
  close(): Promise<void>
}

/** Serves the `http` functions, in the place of API Gateway. */
export async function startApiServer(
  functions: LocalFunctions,
  cors: HttpConfig["cors"],
  port: number,
  strictPort: boolean,
): Promise<ApiServer> {
  const server = createServer((incoming, outgoing) => {
    handle(incoming, outgoing).catch((error) => {
      if (outgoing.headersSent) return outgoing.destroy()
      send(outgoing, Response.json({ message: (error as Error).message }, { status: 500 })).catch(() => {})
    })
  })

  async function handle(incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> {
    const allowed = cors && corsHeadersFor(cors, incoming.headers.origin)
    for (const [name, value] of Object.entries(allowed ?? {})) outgoing.setHeader(name, value)
    // API Gateway answers these itself when CORS is set up.
    if (cors && incoming.method === "OPTIONS" && incoming.headers["access-control-request-method"]) {
      return send(outgoing, new Response(null, { status: 204 }))
    }
    const body = await readBody(incoming)
    if (!body) return send(outgoing, Response.json({ message: "Request Entity Too Large" }, { status: 413 }))
    const response = await functions.fetch(toRequest(incoming, body))
    // The CORS headers of a function are ignored in favour of the ones in the config.
    return send(outgoing, response, cors ? /^access-control-/ : undefined)
  }

  const address = await listen(server, port, strictPort)
  return {
    url: `http://${HOST}:${address}`,
    async close() {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

function corsHeadersFor(cors: NonNullable<HttpConfig["cors"]>, origin: string | undefined) {
  if (!origin || !(cors.origins.includes("*") || cors.origins.includes(origin))) return undefined
  return {
    "access-control-allow-origin": cors.origins.includes("*") ? "*" : origin,
    "access-control-allow-methods": CORS_METHODS.join(","),
    "access-control-allow-headers": corsHeaders(cors).join(","),
    ...(cors.credentials && { "access-control-allow-credentials": "true" }),
    vary: "origin",
  }
}

function toRequest(incoming: IncomingMessage, body: Buffer): Request {
  const headers = new Headers()
  for (const [name, value] of Object.entries(incoming.headers)) {
    for (const item of Array.isArray(value) ? value : [value ?? ""]) headers.append(name, item)
  }
  headers.set("x-forwarded-for", incoming.socket.remoteAddress ?? HOST)
  headers.set("x-forwarded-proto", "http")
  const method = incoming.method ?? "GET"
  const empty = method === "GET" || method === "HEAD" || body.length === 0
  const url = new URL(incoming.url ?? "/", `http://${incoming.headers.host ?? HOST}`)
  return new Request(url, { method, headers, ...(!empty && { body: new Uint8Array(body) }) })
}

/** `undefined` when the body is too large. */
async function readBody(incoming: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of incoming) {
    size += chunk.length
    if (size <= MAX_BODY_BYTES) chunks.push(chunk)
  }
  return size > MAX_BODY_BYTES ? undefined : Buffer.concat(chunks)
}

async function send(outgoing: ServerResponse, response: Response, except?: RegExp): Promise<void> {
  // The whole body at once, as on Lambda.
  const body = Buffer.from(await response.arrayBuffer())
  outgoing.statusCode = response.status
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie" && !except?.test(name)) outgoing.setHeader(name, value)
  })
  const cookies = response.headers.getSetCookie()
  if (cookies.length > 0) outgoing.setHeader("set-cookie", cookies)
  outgoing.end(body)
}
