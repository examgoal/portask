import { describe, expect, it } from "vitest"
import { z } from "zod"
import { matchRoute } from "../../src/adapter/index.ts"
import { type AnyHttp, HttpError, http } from "../../src/index.ts"
import { LocalFunctions } from "../../src/local/index.ts"
import { createTestRunner } from "../../src/testing/index.ts"

const at = (id: string, route: string) => http({ id, route, run: () => id })
const start = async () => ({ runId: "run_1" })
const json = async (response: Response) => ({ status: response.status, body: await response.json() })

describe("routes", () => {
  it("rejects routes that API Gateway wouldn't accept", () => {
    for (const route of [
      "/orders",
      "get /orders",
      "GET orders",
      "GET /orders/",
      "GET //orders",
      "GET /orders/{id",
      "GET /orders/a{id}",
      "GET /{all+}/orders",
      "GET /{id}/{id}",
      "GET /a b",
      "GET  /a",
    ]) {
      expect(() => at("a", route), route).toThrow(TypeError)
    }
  })

  it("prefers fixed parts, then parameters, then the rest, then the default", () => {
    const functions: AnyHttp[] = [
      at("default", "*"),
      at("rest", "ANY /{path+}"),
      at("greedy", "GET /pets/{path+}"),
      at("one", "GET /pets/{id}"),
      at("dog-any", "ANY /pets/dog"),
      at("dog", "GET /pets/dog"),
      at("root", "GET /"),
      at("deep", "GET /pets/dog/{id}"),
    ]
    const find = (method: string, path: string) => {
      const match = matchRoute(functions, method, path)
      return match && [match.fn.id, match.params]
    }
    expect(find("GET", "/pets/dog")).toEqual(["dog", {}])
    expect(find("POST", "/pets/dog")).toEqual(["dog-any", {}])
    expect(find("GET", "/pets/cat")).toEqual(["one", { id: "cat" }])
    expect(find("GET", "/pets/cat/1")).toEqual(["greedy", { path: "cat/1" }])
    expect(find("GET", "/pets/dog/7")).toEqual(["deep", { id: "7" }])
    expect(find("DELETE", "/pets/dog/7")).toEqual(["rest", { path: "pets/dog/7" }])
    expect(find("GET", "/")).toEqual(["root", {}])
    expect(find("POST", "/")).toEqual(["default", {}])
    expect(find("GET", "/pets/a%20b%2Fc")).toEqual(["one", { id: "a b/c" }])
    expect(matchRoute(functions.slice(3, 4), "GET", "/pets/")).toBeUndefined()
    expect(matchRoute(functions.slice(3, 4), "GET", "/pets/%zz")?.params).toEqual({ id: "%zz" })
  })

  it("rejects two functions for the same requests", () => {
    const functions = [at("a", "GET /orders/{id}"), at("b", "GET /orders/{order}")]
    expect(() => new LocalFunctions({ functions, start })).toThrow('Functions "a" and "b" have the same route')
  })
})

describe("http", () => {
  const t = createTestRunner()

  it("validates the parts of a request and answers with JSON", async () => {
    const update = http({
      id: "update",
      route: "PUT /orders/{id}",
      query: z.object({ notify: z.stringbool().default(false) }),
      body: z.object({ total: z.number() }),
      run: ({ params, query, body }) => ({ ...params, ...query, ...body }),
    })
    const request = { params: { id: "a/b" }, body: { total: 3 }, query: { notify: "true" } }
    expect(await json(await t.request(update, request))).toEqual({
      status: 200,
      body: { id: "a/b", notify: true, total: 3 },
    })
    expect(await json(await t.request(update, { params: { id: "1" }, body: { total: "3" as never } }))).toMatchObject({
      status: 400,
      body: { error: { message: expect.stringMatching(/^Invalid body/), details: [{ path: "total" }] } },
    })
    const bad = { params: { id: "1" }, body: { total: 3 }, query: { notify: "maybe" } }
    expect(await json(await t.request(update, bad))).toMatchObject({ status: 400 })
  })

  it("reads forms, and refuses what isn't JSON", async () => {
    const form = http({
      id: "form",
      route: "POST /form",
      body: z.object({ name: z.string(), tag: z.array(z.string()) }),
      run: ({ body }) => body,
    })
    const send = (body: string, type: string) =>
      t.request(form, new Request("http://x/form", { method: "POST", body, headers: { "content-type": type } }))
    expect(await json(await send("name=Ada+L&tag=a&tag=b", "application/x-www-form-urlencoded"))).toEqual({
      status: 200,
      body: { name: "Ada L", tag: ["a", "b"] },
    })
    expect((await send('{"name":"Ada","tag":[]}', "application/vnd.api+json; charset=utf-8")).status).toBe(200)
    expect((await send("{", "application/json")).status).toBe(400)
    expect((await send("", "application/json")).status).toBe(400)
    expect((await send("<a/>", "application/xml")).status).toBe(415)
  })

  it("leaves the request readable, for example to check a signature", async () => {
    const hook = http({
      id: "hook",
      route: "POST /hook",
      body: z.object({ a: z.number() }),
      run: async ({ request, body }) => ({ raw: await request.text(), body, sent: request.headers.get("x-sent") }),
    })
    const request = new Request("http://x/hook", { method: "POST", body: '{ "a": 1 }', headers: { "x-sent": "yes" } })
    expect((await json(await t.request(hook, request))).body).toEqual({
      raw: '{ "a": 1 }',
      body: { a: 1 },
      sent: "yes",
    })
  })

  it("gives the query as text when there is no schema", async () => {
    const search = http({ id: "search", route: "GET /search", run: ({ query }) => query })
    const response = await t.request(search, new Request("http://x/search?a=1&b=2&b=3&__proto__=x"))
    expect(await response.text()).toBe('{"a":"1","b":["2","3"],"__proto__":"x"}')
  })

  it("passes a Response through and turns nothing into 204", async () => {
    const page = http({ id: "page", route: "GET /", run: () => new Response("<h1>Hi</h1>", { status: 201 }) })
    const nothing = http({ id: "nothing", route: "GET /", run: () => {} })
    const response = await t.request(page)
    expect([response.status, await response.text()]).toEqual([201, "<h1>Hi</h1>"])
    expect((await t.request(nothing)).status).toBe(204)
  })

  it("answers with an HttpError and hides every other error", async () => {
    const fail = (error: () => unknown) =>
      t.request(
        http({
          id: "fail",
          route: "GET /",
          run: () => {
            throw error()
          },
        }),
      )
    const gone = await fail(() => new HttpError(410, "Gone", { details: { since: 2020 }, headers: { "x-a": "b" } }))
    expect(gone.headers.get("x-a")).toBe("b")
    expect(await json(gone)).toEqual({ status: 410, body: { error: { message: "Gone", details: { since: 2020 } } } })
    expect(await json(await fail(() => new Error("password is hunter2")))).toEqual({
      status: 500,
      body: { error: { message: "Internal server error" } },
    })
    // A validation error from other code says nothing about the request.
    const inner = await fail(() => {
      z.string().parse(1)
    })
    expect(inner.status).toBe(500)
    expect(() => new HttpError(200, "fine")).toThrow(TypeError)
  })

  it("answers an unknown path like API Gateway", async () => {
    const local = new LocalFunctions({ functions: [at("a", "GET /a")], start })
    expect(await json(await local.fetch(new Request("http://x/b")))).toEqual({
      status: 404,
      body: { message: "Not Found" },
    })
    expect(await json(await local.fetch(new Request("http://x/a?q=1")))).toEqual({ status: 200, body: "a" })
    expect(local.calls).toMatchObject([
      { functionId: "a", status: "completed", output: 200, input: { method: "GET", path: "/a?q=1" } },
    ])
  })
})
