import { request } from "node:http"
import { createClient, devServer } from "portask"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { type DevSession, devUrl, startDev } from "../src/dev/index.ts"
import { loadProject } from "../src/project.ts"
import { config, makeProject } from "./helpers.ts"

const tasks = `import { event, task, unchecked } from "portask"
import { z } from "zod"
export const answer = event({ id: "answer", schema: z.object({ ok: z.boolean() }) })
export const double = task({ id: "double", input: z.object({ n: z.number() }), run: async ({ n }) => n * 2 })
export const ask = task({ id: "ask", run: async (_, ctx) => {
  ctx.log.info("asking")
  return ctx.waitForEvent("wait", answer, { timeout: "1h" })
} })
export const nap = task({ id: "nap", run: async (_, ctx) => {
  const before = await ctx.step("once", () => process.hrtime.bigint())
  await ctx.sleep("nap", "1s")
  return before
} })
export const nightly = task({ id: "nightly", schedule: { cron: "0 2 * * *" }, run: async () => {} })
`

let project: Awaited<ReturnType<typeof makeProject>>
let session: DevSession | undefined

const start = async (options: Partial<Parameters<typeof startDev>[0]> = {}) => {
  session = await startDev({ project: await loadProject(project.root), port: 4500, watch: false, ...options })
  return { session, client: createClient(devServer({ url: session.url })) }
}
const stop = async () => {
  await session?.close()
  session = undefined
}
const until = async (check: () => boolean | Promise<boolean>) => {
  const deadline = Date.now() + 8_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** `fetch` can't change the Host header, so this uses plain HTTP. */
const send = (path: string, headers: Record<string, string>, body?: unknown) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const outgoing = request(new URL(path, session!.url), { method: body ? "POST" : "GET", headers }, (response) => {
      let text = ""
      response
        .on("data", (chunk) => (text += chunk))
        .on("end", () => resolve({ status: response.statusCode!, body: text }))
    })
    outgoing.on("error", reject).end(body && JSON.stringify(body))
  })

beforeEach(async () => {
  project = await makeProject({ "portask.config.ts": config, "src/tasks/all.ts": tasks })
})
afterEach(async () => {
  await stop()
  await project.remove()
})

describe("dev server", () => {
  it("runs tasks for a client and keeps typed values", async () => {
    const { client, session } = await start()
    const nap = client.trigger as unknown as (id: string, input?: unknown) => Promise<{ id: string; taskId: string }>
    const run = await client.runs.wait(await nap("double", { n: 4 }), { interval: "50ms" })
    expect(run).toMatchObject({ status: "completed", output: 8 })
    expect(session.runtime.tasks).toHaveLength(4)
    await expect(nap("nope")).rejects.toThrow("nope")
  })

  it("continues a sleeping run after a restart, without repeating its steps", async () => {
    const first = await start()
    const { runId } = await first.session.runtime.start({ taskId: "nap", payload: { portask: 1 } })
    await until(async () => {
      const { data } = await (await fetch(`${first.session.url}/api/run?id=${runId}`)).json()
      return data.operations.some((operation: any) => operation.type === "sleep")
    })
    const recorded = (await (await fetch(`${first.session.url}/api/run?id=${runId}`)).json()).data.operations[0].result
    await stop()

    const second = await start()
    expect(second.session.resumed).toBe(1)
    await until(async () => (await second.session.runtime.get(runId)).status !== "running")
    expect(await second.session.runtime.get(runId)).toMatchObject({ status: "completed", output: recorded })
  })

  it("checks what dashboard forms send before it reaches a run", async () => {
    const { session } = await start()
    const json = { "content-type": "application/json" }
    const bad = await send("/api/start", json, {
      taskId: "double",
      payload: { portask: 1, input: { n: "4" } },
      check: true,
    })
    expect(bad.status).toBe(400)
    expect(bad.body).toContain("Invalid input for task")

    const { runId } = await session.runtime.start({ taskId: "ask", payload: { portask: 1 } })
    let token: string | undefined
    await until(async () => {
      const { data } = await (await fetch(`${session.url}/api/run?id=${runId}`)).json()
      token = data.operations[0]?.token
      return token !== undefined
    })
    expect((await send("/api/events/complete", json, { token, payload: {}, check: true })).status).toBe(400)
    expect((await session.runtime.get(runId)).status).toBe("running")
    expect((await send("/api/events/complete", json, { token, payload: { ok: true }, check: true })).status).toBe(200)
    await until(async () => (await session.runtime.get(runId)).status === "completed")
  })

  it("starts an optional input, or a scheduled run, without a value", async () => {
    await project.write(
      "src/tasks/all.ts",
      `import { task } from "portask"
import { z } from "zod"
export const maybe = task({ id: "maybe", input: z.string().optional(), run: async (text) => text ?? "nothing" })
export const report = task({
  id: "report",
  input: z.object({ day: z.date() }),
  schedule: { cron: "5/15 * * * *", input: ({ scheduledAt }) => ({ day: scheduledAt }) },
  run: async ({ day }) => day.getTime(),
})`,
    )
    const { session } = await start()
    const json = { "content-type": "application/json" }
    const run = async (taskId: string, payload: unknown) => {
      const { status, body } = await send("/api/start", json, { taskId, payload, check: true })
      expect(status).toBe(200)
      const { runId } = JSON.parse(body).data
      await until(async () => (await session.runtime.get(runId)).status !== "running")
      return session.runtime.get(runId)
    }
    expect(await run("maybe", { portask: 1 })).toMatchObject({ output: "nothing" })
    expect(await run("report", { portask: 1, scheduledAt: new Date(5).toISOString() })).toMatchObject({ output: 5 })
    // Croner alone would refuse "5/15".
    const { data } = await (await fetch(`${session.url}/api/overview`)).json()
    const next = new Date(data.tasks.find((task: any) => task.id === "report").schedule.nextAt)
    expect([5, 20, 35, 50]).toContain(next.getUTCMinutes())
  })

  it("explains a database it can't read", async () => {
    await project.write(".portask/dev.db", "this is not a database, but it is long enough to look like one ".repeat(20))
    await expect(start()).rejects.toThrow("so you can delete it to start over")
  })

  it("only answers this machine's own pages", async () => {
    await start()
    const json = { "content-type": "application/json" }
    const body = { taskId: "ask", payload: { portask: 1 } }
    const { port } = new URL(session!.url)
    expect((await send("/api/overview", {})).status).toBe(200)
    expect((await send("/api/overview", { host: `localhost:${port}` })).status).toBe(200)
    expect((await send("/api/overview", { host: `evil.example:${port}` })).status).toBe(403)
    expect((await send("/api/overview", { host: `127.0.0.1.evil.example:${port}` })).status).toBe(403)
    expect((await send("/api/start", { ...json, origin: "https://evil.example" }, body)).status).toBe(403)
    expect((await send("/api/start", { ...json, origin: "null" }, body)).status).toBe(403)
    // A cross-site form can only send these types, and the browser would not ask first.
    expect((await send("/api/start", { "content-type": "text/plain" }, body)).status).toBe(403)
    expect(await (await fetch(`${session!.url}/api/runs`)).json()).toEqual({ data: [] })
    expect((await send("/..%2f..%2fpackage.json", {})).status).toBe(404)
    expect((await send("/../../../package.json", {})).status).toBe(404)
  })

  it("moves to a free port, remembers it, and is alone in its project", async () => {
    await start()
    const url = session!.url
    expect(await devUrl(project.root)).toBe(url)
    await expect(startDev({ project: await loadProject(project.root), port: 4500 })).rejects.toThrow("already running")

    const other = await makeProject({ "portask.config.ts": config, "src/tasks/all.ts": tasks })
    try {
      const loaded = await loadProject(other.root)
      const { port } = new URL(url)
      await expect(startDev({ project: loaded, port: Number(port), strictPort: true })).rejects.toThrow("in use")
      const second = await startDev({ project: loaded, port: Number(port), watch: false })
      expect(second.url).not.toBe(url)
      await second.close()
    } finally {
      await other.remove()
    }
  })

  it("reloads changed tasks and keeps the last good version when they break", async () => {
    let loads = 0
    const errors: string[] = []
    const stale: string[] = []
    await start({
      watch: true,
      onStale: (file) => stale.push(file),
      onLoad: () => loads++,
      onLoadError: (error) => errors.push(error.message),
    })
    const overview = async () => (await (await fetch(`${session!.url}/api/overview`)).json()).data
    const nightly = (await overview()).tasks.find((task: any) => task.id === "nightly")
    expect(nightly.schedule.nextAt).toBeGreaterThan(Date.now())
    // Let the watcher finish looking through the folder.
    await new Promise((resolve) => setTimeout(resolve, 300))

    await project.write("src/tasks/all.ts", "export const = broken")
    await until(() => errors.length > 0)
    expect(errors[0]).toContain("all.ts:1")
    expect(await overview()).toMatchObject({ loadError: errors[0], tasks: { length: 4 } })

    await project.write("src/tasks/all.ts", `${tasks}\nexport const extra = task({ id: "extra", run: async () => 1 })`)
    await until(() => loads > 1)
    expect((await overview()).tasks).toHaveLength(5)
    expect((await overview()).loadError).toBeUndefined()

    // What a step writes is not a source, so it must not interrupt anything.
    const before = loads
    await project.write("src/data.json", "{}")
    await project.write("portask.config.ts", `${config}// changed`)
    await until(() => stale.length > 0)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(stale).toEqual(["portask.config.ts"])
    expect(loads).toBe(before)
  })
})

describe("functions", () => {
  const functions = `import { fn, http, HttpError, queue, subscribe, topic } from "portask"
import { z } from "zod"
import { double } from "../tasks/all.js"
export const paid = topic({ id: "paid", schema: z.object({ id: z.string() }) })
export const jobs = queue({ id: "jobs", schema: z.object({ id: z.string() }), run: ({ id }, ctx) => ctx.log.info("job", { id }) })
export const onPaid = subscribe({ id: "on-paid", topic: paid, run: ({ id }, ctx) => ctx.send(jobs, { id }) })
export const pay = http({
  id: "pay",
  route: "POST /orders/{id}/pay",
  body: z.object({ total: z.number() }),
  run: async ({ params, body }, ctx) => {
    if (body.total < 0) throw new HttpError(422, "Negative")
    await ctx.publish(paid, { id: params.id })
    const run = await ctx.start(double, { n: body.total })
    const headers = new Headers({ "x-run": run.id })
    headers.append("set-cookie", "a=1")
    headers.append("set-cookie", "b=2")
    return Response.json({ ok: true }, { status: 201, headers })
  },
})
export const nightlyFn = fn({ id: "nightly-fn", schedule: { cron: "0 3 * * *" }, run: () => 1 })
`
  beforeEach(() => project.write("src/functions/all.ts", functions))
  const post = (url: string, body: string, headers: Record<string, string> = {}) =>
    fetch(url, { method: "POST", body, headers: { "content-type": "application/json", ...headers } })

  it("serves endpoints, and everything that follows from a request", async () => {
    const { session } = await start()
    const url = `${session.apiUrl}/orders/a%2Fb/pay`
    const response = await post(url, '{"total":4}')
    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({ ok: true })
    expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"])
    expect(await session.runtime.get(response.headers.get("x-run")!)).toMatchObject({ taskId: "double" })
    await until(() => session.runtime.functions.calls.length === 3)
    expect(session.runtime.functions.calls.map(({ functionId, status }) => [functionId, status])).toEqual([
      ["jobs", "completed"],
      ["on-paid", "completed"],
      ["pay", "completed"],
    ])
    expect(session.runtime.functions.calls[0]).toMatchObject({ input: { id: "a/b" }, logs: [{ message: "job" }] })

    expect((await post(url, '{"total":-1}')).status).toBe(422)
    expect((await post(url, "{")).status).toBe(400)
    expect((await fetch(url)).status).toBe(404)
    expect((await post(url, `"${"x".repeat(6_000_000)}"`)).status).toBe(413)
    // Not configured, so browsers keep other origins out.
    const preflight = { method: "OPTIONS", headers: { origin: "http://x", "access-control-request-method": "POST" } }
    expect((await fetch(url, preflight)).status).toBe(404)
  })

  it("answers preflight requests like API Gateway", async () => {
    await project.write(
      "portask.config.ts",
      config.replace(
        'app: "test"',
        'app: "test", http: { cors: { origins: ["https://shop.example"], headers: ["X-Shop"], credentials: true } }',
      ),
    )
    const { session } = await start()
    const url = `${session.apiUrl}/orders/1/pay`
    const headers = { origin: "https://shop.example", "access-control-request-method": "POST" }
    const preflight = await fetch(url, { method: "OPTIONS", headers })
    expect(preflight.status).toBe(204)
    expect(Object.fromEntries(preflight.headers)).toMatchObject({
      "access-control-allow-origin": "https://shop.example",
      "access-control-allow-headers": "content-type,authorization,x-shop",
      "access-control-allow-credentials": "true",
    })
    const other = await post(url, '{"total":1}', { origin: "https://evil.example" })
    expect([other.status, other.headers.get("access-control-allow-origin")]).toEqual([201, null])
  })

  it("tells the dashboard about functions, and runs them from its forms", async () => {
    const { session } = await start()
    const overview = (await (await fetch(`${session.url}/api/overview`)).json()).data
    expect(overview.functions).toEqual([
      { id: "jobs", kind: "queue", takesInput: true },
      {
        id: "nightly-fn",
        kind: "fn",
        takesInput: false,
        schedule: { cron: "0 3 * * *", timezone: "UTC", nextAt: expect.any(Number) },
      },
      { id: "on-paid", kind: "subscriber", takesInput: true, topic: "paid" },
      { id: "pay", kind: "http", takesInput: true, route: "POST /orders/{id}/pay" },
    ])
    expect(overview).toMatchObject({ topics: ["paid"], apiUrl: session.apiUrl })
    const form = async (path: string, body: object) => (await post(session.url + path, JSON.stringify(body))).json()
    expect(await form("/api/request", { method: "POST", path: "/orders/1/pay", body: '{"total":1}' })).toMatchObject({
      data: { status: 201, body: '{"ok":true}' },
    })
    expect(await form("/api/call", { functionId: "nightly-fn", payload: { portask: 1 } })).toEqual({ data: 1 })
    expect(await form("/api/send", { queueId: "jobs", message: {}, check: true })).toMatchObject({
      error: { message: expect.stringContaining('Invalid message for queue "jobs"') },
    })
    expect(await form("/api/publish", { topicId: "paid", message: { id: "9" }, check: true })).toEqual({ data: null })
    await until(async () => {
      const { data } = await (await fetch(`${session.url}/api/calls?function=jobs`)).json()
      return data.some((call: any) => call.input.id === "9" && call.status === "completed")
    })
  })

  it("starts serving endpoints when the first one is added", async () => {
    await project.write("src/functions/all.ts", "export {}")
    const { session } = await start({ watch: true })
    expect(session.apiUrl).toBeUndefined()
    await new Promise((resolve) => setTimeout(resolve, 300))
    await project.write("src/functions/all.ts", functions)
    await until(() => session.apiUrl !== undefined)
    expect((await post(`${session.apiUrl}/orders/1/pay`, '{"total":1}')).status).toBe(201)
  })
})
