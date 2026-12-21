import { SerializationError } from "./errors.ts"

/** Plain JSON: what engines store and send. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json }

/**
 * Largest encoded value allowed for one input, step result, event payload or output.
 * AWS Lambda durable functions and Cloudflare Workflows both stop at about 1 MB.
 */
export const MAX_ENCODED_BYTES = 1_000_000

const TAG = "$portask"

/**
 * Encodes a value as JSON without losing `Date`, `Map`, `Set`, `bigint`, `Uint8Array`, `Buffer`,
 * `undefined` or non-finite numbers. Anything else that JSON would mangle is rejected.
 */
export function encode(value: unknown, what = "value"): Json {
  const encoded = encodeValue(value, what, "", new Set())
  const text = JSON.stringify(encoded)
  // A string of length n is at most 3n bytes, so most values skip the exact count.
  if (text.length * 3 > MAX_ENCODED_BYTES) {
    const bytes = Buffer.byteLength(text)
    if (bytes > MAX_ENCODED_BYTES) {
      throw new SerializationError(
        `The ${what} is ${(bytes / 1_000_000).toFixed(1)} MB when encoded, over the 1 MB limit. ` +
          "Store it elsewhere (for example in object storage) and return a reference to it.",
      )
    }
  }
  return encoded
}

function encodeValue(value: unknown, what: string, path: string, seen: Set<object>): Json {
  switch (typeof value) {
    case "string":
    case "boolean":
      return value
    case "number":
      return Number.isFinite(value) && !Object.is(value, -0)
        ? value
        : { [TAG]: "number", v: Object.is(value, -0) ? "-0" : String(value) }
    case "undefined":
      return { [TAG]: "undefined" }
    case "bigint":
      return { [TAG]: "bigint", v: value.toString() }
    case "function":
    case "symbol":
      throw new SerializationError(`The ${what} has a ${typeof value} at ${at(path)}, which can't be stored.`)
  }
  if (value === null) return null
  const object = value as object
  if (seen.has(object)) {
    throw new SerializationError(`The ${what} refers to itself at ${at(path)}, which can't be stored.`)
  }
  seen.add(object)
  try {
    return encodeObject(object, what, path, seen)
  } finally {
    seen.delete(object)
  }
}

function encodeObject(value: object, what: string, path: string, seen: Set<object>): Json {
  if (Array.isArray(value)) {
    // Array.from visits holes too, so a sparse array keeps its length.
    return Array.from(value, (item, index) => encodeValue(item, what, `${path}[${index}]`, seen))
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new SerializationError(`The ${what} has an invalid Date at ${at(path)}.`)
    }
    return { [TAG]: "date", v: value.toISOString() }
  }
  if (value instanceof Map) {
    return {
      [TAG]: "map",
      v: [...value].map(([key, item]) => [
        encodeValue(key, what, `${path}.<key>`, seen),
        encodeValue(item, what, `${path}.get(${String(key)})`, seen),
      ]),
    }
  }
  if (value instanceof Set) {
    return { [TAG]: "set", v: [...value].map((item) => encodeValue(item, what, `${path}.<item>`, seen)) }
  }
  if (value instanceof Uint8Array) {
    return {
      [TAG]: Buffer.isBuffer(value) ? "buffer" : "bytes",
      v: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64"),
    }
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== null && Object.getPrototypeOf(prototype) !== null) {
    const name = value.constructor?.name ?? "class"
    throw new SerializationError(
      `The ${what} has a ${name} instance at ${at(path)}. Only plain objects, arrays, Date, Map, Set, bigint and Uint8Array can be stored; return the fields you need instead.`,
    )
  }
  const out: { [key: string]: Json } = {}
  for (const [key, item] of Object.entries(value)) {
    // Same as JSON: an undefined property and a missing one read back alike.
    if (item !== undefined) setKey(out, key, encodeValue(item, what, path ? `${path}.${key}` : key, seen))
  }
  return Object.hasOwn(out, TAG) ? { [TAG]: "object", v: out } : out
}

/** Reverses {@link encode}. */
export function decode(json: Json): unknown {
  if (json === null || typeof json !== "object") return json
  if (Array.isArray(json)) return json.map(decode)
  if (Object.hasOwn(json, TAG)) {
    const v = json.v as Json
    switch (json[TAG]) {
      case "undefined":
        return undefined
      case "number":
        return Number(v)
      case "bigint":
        return BigInt(v as string)
      case "date":
        return new Date(v as string)
      case "map":
        return new Map((v as [Json, Json][]).map(([key, item]) => [decode(key), decode(item)]))
      case "set":
        return new Set((v as Json[]).map(decode))
      case "bytes":
        return new Uint8Array(Buffer.from(v as string, "base64"))
      case "buffer":
        return Buffer.from(v as string, "base64")
      case "object":
        return decodeEntries(v as { [key: string]: Json })
      default:
        throw new SerializationError(
          `Unknown encoded type "${String(json[TAG])}". It may come from a newer version of portask.`,
        )
    }
  }
  return decodeEntries(json)
}

function decodeEntries(json: { [key: string]: Json }): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(json)) setKey(out, key, decode(item))
  return out
}

/** Assigning `__proto__` would change the prototype instead of adding a key. */
function setKey(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true })
  } else {
    target[key] = value
  }
}

const at = (path: string): string => (path ? `"${path}"` : "its top level")
