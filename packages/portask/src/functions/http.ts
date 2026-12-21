import { PortaskError } from "../errors.ts"
import { assertId } from "../event.ts"
import type { Schema, SchemaOutput } from "../schema.ts"
import type { PlatformOptions } from "../task.ts"
import { define, type FUNCTION, type FunctionContext } from "./define.ts"

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "ANY"] as const
export type HttpMethod = (typeof METHODS)[number]

type ParamNames<Path extends string> = Path extends `${string}{${infer Name}}${infer Rest}`
  ? (Name extends `${infer Greedy}+` ? Greedy : Name) | ParamNames<Rest>
  : never

/** The path parameters of a route, such as `{ id: string }` for `"GET /orders/{id}"`. */
export type RouteParams<R extends string> = string extends R
  ? Record<string, string>
  : { [Name in ParamNames<R>]: string }

/** Checks a literal route. A plain `string` is checked when the function is defined. */
type CheckRoute<R extends string> = string extends R
  ? R
  : R extends "*" | `${HttpMethod} /${string}`
    ? R
    : 'A route is a method and a path, such as "GET /orders/{id}", or "*" for everything else'

export type RawQuery = Record<string, string | string[] | undefined>

export interface HttpInput<Params, Query, Body> {
  /** The variable parts of the path, decoded. */
  readonly params: Params
  /** The query string, validated if the function has a `query` schema. Repeated names give an array. */
  readonly query: Query
  /** The validated body. `undefined` without a `body` schema: read `request` instead. */
  readonly body: Body
  /** The whole request. Its body can still be read, for example to check a signature. */
  readonly request: Request
}

export interface HttpOptions<
  Id extends string,
  R extends string,
  Q extends Schema | undefined,
  B extends Schema | undefined,
> {
  /** Unique among your project's functions and tasks. */
  id: Id
  /**
   * A method and a path, such as `"GET /orders/{id}"`. `ANY` matches every method, `{name}` one part of
   * the path, and `{name+}` at the end all that is left. `"*"` gets every request that no other route does.
   */
  route: CheckRoute<R>
  /** Validates the query string. Its values are strings, so use for example `z.coerce.number()`. */
  query?: Q
  /** Validates a JSON or form body. */
  body?: B
  platform?: PlatformOptions
  /** Returns a `Response`, or anything else to send as JSON. Nothing gives an empty `204`. */
  run: (
    input: HttpInput<
      RouteParams<R>,
      Q extends Schema ? SchemaOutput<Q> : RawQuery,
      B extends Schema ? SchemaOutput<B> : undefined
    >,
    ctx: FunctionContext,
  ) => unknown
}

export interface Route {
  readonly method: HttpMethod
  /** `undefined` for `"*"`. */
  readonly path: string | undefined
}

export interface Http<
  Id extends string = string,
  R extends string = string,
  Q extends Schema | undefined = Schema | undefined,
  B extends Schema | undefined = Schema | undefined,
> {
  readonly [FUNCTION]: true
  readonly kind: "http"
  readonly id: Id
  readonly platform: PlatformOptions
  readonly route: R
  readonly query: Q
  readonly body: B
  readonly run: (input: any, ctx: FunctionContext) => unknown
}
export type AnyHttp = Http<string, any, any, any>

/**
 * Defines an HTTP endpoint. Endpoints are open to everyone, so check who is calling where it matters.
 *
 * @example
 * export const getOrder = http({
 *   id: "get-order",
 *   route: "GET /orders/{id}",
 *   run: async ({ params }) => {
 *     const order = await db.orders.get(params.id)
 *     if (!order) throw new HttpError(404, "There is no such order")
 *     return order
 *   },
 * })
 */
export function http<
  const Id extends string,
  const R extends string,
  Q extends Schema | undefined = undefined,
  B extends Schema | undefined = undefined,
>(options: HttpOptions<Id, R, Q, B>): Http<Id, R, Q, B> {
  assertId("function", options.id)
  const route = options.route as string as R
  parseRoute(route, options.id)
  return define("http", options, { route, query: options.query as Q, body: options.body as B, run: options.run })
}

const HTTP_ERROR: unique symbol = Symbol.for("portask.http-error") as never

export interface HttpErrorOptions extends ErrorOptions {
  /** Sent along as `error.details`. */
  details?: unknown
  headers?: Record<string, string>
}

/** Throw in an `http` function to answer with an error status and `{ "error": { "message": … } }`. */
export class HttpError extends PortaskError {
  override name = "HttpError"
  readonly status: number
  readonly details: unknown
  readonly headers: Record<string, string>

  constructor(status: number, message: string, { details, headers = {}, ...options }: HttpErrorOptions = {}) {
    super(message, options)
    if (!Number.isInteger(status) || status < 400 || status > 599) {
      throw new TypeError(`The status of an HttpError must be from 400 to 599, got ${status}`)
    }
    this.status = status
    this.details = details
    this.headers = headers
  }

  get [HTTP_ERROR](): true {
    return true
  }
}

export const isHttpError = (error: unknown): error is HttpError =>
  typeof error === "object" && error !== null && HTTP_ERROR in error

type Segment = { text: string } | { name: string; greedy: boolean }

interface ParsedRoute extends Route {
  readonly segments: readonly Segment[]
}

export function parseRoute(route: string, id: string): ParsedRoute {
  if (route === "*") return { method: "ANY", path: undefined, segments: [] }
  const fail = (reason: string): never => {
    throw new TypeError(`Invalid route "${route}" of function "${id}": ${reason}`)
  }
  const [method, path, ...rest] = route.split(" ")
  if (!METHODS.includes(method as HttpMethod)) fail(`start with one of ${METHODS.join(", ")}`)
  if (!path?.startsWith("/") || rest.length > 0)
    fail('follow the method with one space and a path that starts with "/"')
  if (path === "/") return { method: method as HttpMethod, path: "/", segments: [] }
  const parts = path!.slice(1).split("/")
  const names = new Set<string>()
  const segments = parts.map((part, index): Segment => {
    if (part === "") return fail('the path must not have empty parts or end with "/"')
    const [, name, greedy] = /^\{([a-zA-Z_]\w*)(\+?)\}$/.exec(part) ?? []
    if (name === undefined) {
      if (!/^[\w.~!$&'()*,;=:@-]+$/.test(part)) fail(`"${part}" has to be plain text or a whole {parameter}`)
      return { text: part }
    }
    if (names.has(name)) fail(`{${name}} is there twice`)
    names.add(name)
    if (greedy && index < parts.length - 1) fail(`{${name}+} takes the rest of the path, so it has to be last`)
    return { name, greedy: greedy === "+" }
  })
  return { method: method as HttpMethod, path: path!, segments }
}

/** Rejects functions that would get the same requests. */
export function checkRoutes(functions: Iterable<AnyHttp>): void {
  const seen = new Map<string, AnyHttp>()
  for (const fn of functions) {
    const shape = routeShape(fn)
    const other = seen.get(shape)
    if (other) throw new PortaskError(`Functions "${other.id}" and "${fn.id}" have the same route: ${fn.route}`)
    seen.set(shape, fn)
  }
}

/** Equal for routes that match the same requests, such as `GET /a/{x}` and `GET /a/{y}`. */
function routeShape({ route, id }: AnyHttp): string {
  const { method, path, segments } = parseRoute(route, id)
  if (path === undefined) return "*"
  return `${method} /${segments.map((part) => ("text" in part ? part.text : part.greedy ? "{+}" : "{}")).join("/")}`
}

export interface RouteMatch {
  fn: AnyHttp
  params: Record<string, string>
}

/**
 * Finds the function for a request in the order that API Gateway uses: a fixed part of a path wins
 * over a parameter, that over `{rest+}`, and a method over `ANY`. `"*"` comes last.
 */
export function matchRoute(functions: Iterable<AnyHttp>, method: string, pathname: string): RouteMatch | undefined {
  const parts = pathname === "/" ? [] : pathname.slice(1).split("/")
  let best: { match: RouteMatch; rank: string } | undefined
  for (const fn of functions) {
    const route = parseRoute(fn.route, fn.id)
    if (route.method !== "ANY" && route.method !== method) continue
    const params = route.path === undefined ? {} : matchSegments(route.segments, parts)
    if (!params) continue
    // Compared as text, so a lower character at the first difference wins.
    const rank =
      route.path === undefined
        ? "9"
        : route.segments.map((part) => ("text" in part ? "0" : part.greedy ? "2" : "1")).join("") +
          (route.method === "ANY" ? "-1" : "-0")
    if (!best || rank < best.rank) best = { match: { fn, params }, rank }
  }
  return best?.match
}

function matchSegments(segments: readonly Segment[], parts: readonly string[]): Record<string, string> | undefined {
  const params: Record<string, string> = {}
  for (const [index, segment] of segments.entries()) {
    if (parts[index] === undefined || parts[index] === "") return undefined
    if ("text" in segment) {
      if (decode(parts[index]) !== segment.text) return undefined
    } else if (segment.greedy) {
      params[segment.name] = parts.slice(index).map(decode).join("/")
      return params
    } else {
      params[segment.name] = decode(parts[index])
    }
  }
  return parts.length === segments.length ? params : undefined
}

function decode(part: string): string {
  try {
    return decodeURIComponent(part)
  } catch {
    return part
  }
}
