import { runInNewContext } from "node:vm"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import { readEnvelope } from "../src/adapter/engine.ts"
import { decode, encode, type Json } from "../src/codec.ts"
import { parseCron } from "../src/cron.ts"
import { type Duration, durationToMs, formatMs } from "../src/duration.ts"
import {
  deserializeError,
  NonRetryableError,
  PortaskError,
  RetryAfterError,
  StepFailedError,
  serializeError,
  ValidationError,
} from "../src/errors.ts"
import { defineConfig, event, isTask, task } from "../src/index.ts"
import { nextRetryDelay, resolveRetry } from "../src/retry.ts"

const roundTrip = (value: unknown) => decode(JSON.parse(JSON.stringify(encode(value))) as Json)

describe("codec", () => {
  it.each([
    ["plain data", { a: [1, "two", null, true], b: { c: 1.5 } }],
    ["dates and bigints", [new Date(0), 10n ** 30n]],
    ["maps with object keys", new Map([[{ id: 1 }, new Set(["x"])]])],
    ["special numbers", [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0]],
    ["undefined", undefined],
    ["undefined in arrays", [undefined, 1]],
    ["bytes", new Uint8Array([1, 2, 3])],
    ["data that looks like a tag", { $portask: "date", v: "x" }],
    ["nested data that looks like a tag", { a: { $portask: { $portask: 1 } } }],
  ])("round-trips %s", (_, value) => {
    expect(roundTrip(value)).toEqual(value)
  })

  it("leaves plain JSON as it is, so payloads stay readable", () => {
    const value = { to: "a@b.c", tags: ["x"] }
    expect(encode(value)).toEqual(value)
  })

  // Runs can stay in progress for a year, so what earlier versions wrote has to stay readable.
  it("reads the format that 0.1 wrote", () => {
    const stored = {
      date: { $portask: "date", v: "2026-01-02T03:04:05.678Z" },
      map: { $portask: "map", v: [["a", { $portask: "set", v: [1, 2] }]] },
      big: { $portask: "bigint", v: "12345678901234567890" },
      bytes: { $portask: "bytes", v: "AH//" },
      list: [{ $portask: "undefined" }, null, { $portask: "number", v: "NaN" }, { $portask: "number", v: "-0" }],
      tagged: { $portask: "object", v: { $portask: "mine" } },
    }
    const value = {
      date: new Date("2026-01-02T03:04:05.678Z"),
      map: new Map([["a", new Set([1, 2])]]),
      big: 12345678901234567890n,
      bytes: new Uint8Array([0, 127, 255]),
      list: [undefined, null, Number.NaN, -0],
      tagged: { $portask: "mine" },
    }
    expect(decode(stored)).toStrictEqual(value)
    expect(encode(value)).toStrictEqual(stored)
    expect(() => decode({ $portask: "later" })).toThrow("newer version")
    expect(readEnvelope({ portask: 1, input: 5 })).toEqual({ portask: 1, input: 5 })
    expect(readEnvelope({ any: "json" })).toEqual({ portask: 1, input: { any: "json" } })
    expect(() => readEnvelope({ portask: 2, input: 5 })).toThrow("newer version")
  })

  it("does not let __proto__ keys change a prototype", () => {
    const value = JSON.parse('{"__proto__":{"admin":true}}')
    const out = roundTrip(value) as Record<string, unknown>
    expect(out.admin).toBeUndefined()
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(Object.keys(out)).toEqual(["__proto__"])
  })

  it("reads only the viewed part of a shared buffer", () => {
    expect(roundTrip(new Uint8Array([1, 2, 3, 4]).subarray(1, 3))).toEqual(new Uint8Array([2, 3]))
  })

  it("says what can't be stored and where", () => {
    const loop: Record<string, unknown> = {}
    loop.self = { loop }
    expect(() => encode({ user: { save() {} } })).toThrow('function at "user.save"')
    expect(() => encode({ list: [new URL("https://a.b")] })).toThrow('URL instance at "list[0]"')
    expect(() => encode(loop)).toThrow('refers to itself at "self.loop"')
    expect(() => encode({ at: new Date("nope") })).toThrow('invalid Date at "at"')
  })

  it("allows the same object twice when it is not a loop", () => {
    const shared = { a: 1 }
    expect(roundTrip([shared, shared])).toEqual([shared, shared])
  })

  it("enforces the platform size limit in bytes, not characters", () => {
    expect(() => encode("x".repeat(999_000))).not.toThrow()
    expect(() => encode("é".repeat(600_000), "result")).toThrow(/The result is 1\.2 MB when encoded/)
  })
})

describe("durations", () => {
  it("converts and formats", () => {
    expect(["500ms", "1.5s", "2m", "1h", "3d", "1w"].map((d) => durationToMs(d as Duration))).toEqual([
      500, 1_500, 120_000, 3_600_000, 259_200_000, 604_800_000,
    ])
    expect([5, 90_000, 93_784_000].map(formatMs)).toEqual(["5ms", "1m 30s", "1d 2h"])
  })

  it.each(["3 days", "", "-1s", "s", "1e3s"])("rejects %j", (value) => {
    expect(() => durationToMs(value as Duration)).toThrow("Invalid duration")
  })
})

describe("retries", () => {
  it("backs off up to the maximum", () => {
    const policy = resolveRetry({ maxAttempts: 9, initialDelay: "1s", maxDelay: "5s", jitter: false })
    expect([1, 2, 3, 4, 9].map((n) => nextRetryDelay(policy, new Error(), n))).toEqual([1000, 2000, 4000, 5000, null])
  })

  it("jitters between half and all of the delay", () => {
    const policy = resolveRetry({ initialDelay: "10s" })
    expect([0, 1].map((r) => nextRetryDelay(policy, new Error(), 1, () => r))).toEqual([5000, 10000])
  })

  it("merges a step's policy over its task's", () => {
    expect(resolveRetry({ maxAttempts: 7, backoff: 3 }, { maxAttempts: 2 })).toMatchObject({
      maxAttempts: 2,
      backoff: 3,
    })
    expect(resolveRetry({ maxAttempts: 7 }, false).maxAttempts).toBe(1)
    expect(resolveRetry(false, { maxAttempts: 4 }).maxAttempts).toBe(4)
  })

  it("ignores a retryAfter that is not a duration", () => {
    const error = new RetryAfterError("busy", { retryAfter: `${Number("tomorrow")}s` })
    expect(nextRetryDelay(resolveRetry({ jitter: false }), error, 1)).toBe(1_000)
  })

  it("lets errors decide", () => {
    const policy = resolveRetry()
    expect(nextRetryDelay(policy, new NonRetryableError("no"), 1)).toBeNull()
    expect(nextRetryDelay(policy, new RetryAfterError("later", { retryAfter: "42s" }), 1)).toBe(42_000)
    expect(nextRetryDelay(policy, new RetryAfterError("later", { retryAfter: "42s" }), 3)).toBeNull()
  })
})

describe("errors", () => {
  it("keep their class, cause and details when stored", () => {
    const cause = Object.assign(new Error("no funds"), { name: "CardDeclined" })
    const back = deserializeError(JSON.parse(JSON.stringify(serializeError(new StepFailedError("charge", cause)))))
    expect(back).toBeInstanceOf(StepFailedError)
    expect(back).toMatchObject({ step: "charge", cause: { name: "CardDeclined", message: "no funds" } })
  })

  it("cope with odd values and endless causes", () => {
    expect(serializeError("text")).toEqual({ name: "Error", message: "text" })
    expect(serializeError({ code: 1 }).message).toBe('Non-error thrown: {"code":1}')
    const loop = new Error("loop")
    loop.cause = loop
    expect(() => JSON.stringify(serializeError(loop))).not.toThrow()
  })

  it("describe themselves when they have no message", () => {
    const refused = Object.assign(new AggregateError([new Error("connect ECONNREFUSED ::1:9")]), {
      code: "ECONNREFUSED",
    })
    expect(serializeError(refused)).toMatchObject({
      message: "connect ECONNREFUSED ::1:9",
      data: { code: "ECONNREFUSED" },
    })
    const foreign = runInNewContext('new TypeError("from another realm")')
    expect(serializeError(foreign)).toMatchObject({ name: "TypeError", message: "from another realm" })
  })

  it("stay small, and keep the stack below a long message", () => {
    const stored = serializeError(new Error("x".repeat(1_000_000), { cause: new Error("y".repeat(1_000_000)) }))
    expect(stored.message).toMatch(/^x{8000}… \(992000 more characters\)$/)
    expect(stored.stack).toContain("values.test.ts")
    expect(JSON.stringify(stored).length).toBeLessThan(100_000)
  })

  it("get their class back, whichever portask error they are", () => {
    const again = deserializeError(serializeError(new RetryAfterError("busy", { retryAfter: "5s" })))
    expect(again).toBeInstanceOf(RetryAfterError)
    expect(again).toMatchObject({ retryAfter: "5s" })
    expect(deserializeError({ name: "PortaskError", message: "The run was cancelled" })).toBeInstanceOf(PortaskError)
  })

  it("list every validation issue", () => {
    const error = new ValidationError("input", [
      { path: "a.b", message: "Required" },
      { path: "", message: "Bad" },
    ])
    expect(error.message).toBe("Invalid input: a.b: Required; Bad")
  })
})

describe("cron", () => {
  it("parses names, lists, ranges and steps", () => {
    expect(parseCron("*/20 9-17/4 1,15 JAN-mar MON-fri")).toEqual({
      minute: [0, 20, 40],
      hour: [9, 13, 17],
      dayOfMonth: [1, 15],
      month: [1, 2, 3],
      dayOfWeek: [1, 2, 3, 4, 5],
    })
    expect(parseCron("50/5 * * * 7").minute).toEqual([50, 55])
    expect(["7", "0,7", "5-7", "*/2"].map((day) => parseCron(`0 0 * * ${day}`).dayOfWeek)).toEqual([
      [0],
      [0],
      [0, 5, 6],
      [0, 2, 4, 6],
    ])
  })

  it.each([
    ["60 * * * *", "minute"],
    ["* 24 * * *", "hour"],
    ["* * 0 * *", "day of month"],
    ["* * * FOO *", "month"],
    ["* * L * *", "day of month"],
    ["* * * * MON#2", "day of week"],
    ["*/0 * * * *", "minute"],
    ["5-1 * * * *", "runs backwards"],
    ["* * * *", "It has 4"],
  ])("rejects %j", (expression, message) => {
    expect(() => parseCron(expression)).toThrow(message)
  })
})

describe("definitions", () => {
  it("reject ids that a platform would refuse", () => {
    expect(() => task({ id: "send email", run: async () => {} })).toThrow('Invalid task id "send email"')
    expect(() => event({ id: "1st", schema: z.any() })).toThrow("Invalid event id")
  })

  it("check at run time what types can't when values are dynamic", () => {
    const cron = "0 9 * *" as string
    expect(() => task({ id: "a", schedule: { cron }, run: async () => {} })).toThrow("needs five fields")
    expect(() =>
      task({ id: "a", schedule: { cron: "* * * * *", timezone: "Mars/Base" }, run: async () => {} }),
    ).toThrow("not a known time zone")
    expect(() => task({ id: "a", maxDuration: "400d", run: async () => {} })).toThrow("maxDuration")
    expect(() => task({ id: "a", retry: { maxAttempts: 0 }, run: async () => {} })).toThrow("maxAttempts")
    expect(() => defineConfig({ app: "My App" })).toThrow("Invalid app name")
  })

  it("are recognised by brand", () => {
    expect(isTask(task({ id: "a", run: async () => {} }))).toBe(true)
    expect(isTask({ id: "a", run: async () => {} })).toBe(false)
  })
})
