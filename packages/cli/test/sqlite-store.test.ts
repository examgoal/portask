import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { type ConformanceOutcome, type ConformanceRequest, conformanceCases } from "portask/conformance"
import { LocalRuntime, VirtualClock } from "portask/local"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { SqliteStore } from "../src/dev/sqlite-store.ts"

let folder: string
let files = 0
beforeAll(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "portask-store-"))
})
afterAll(() => rm(folder, { recursive: true, force: true }))
const newFile = () => path.join(folder, `${++files}.db`)

/** Runs a case while restarting at every wait, so nothing can depend on what was only in memory. */
async function execute({ task, tasks, payload, events }: ConformanceRequest): Promise<ConformanceOutcome> {
  const file = newFile()
  const clock = new VirtualClock()
  const open = () => {
    const store = new SqliteStore(file)
    const runtime = new LocalRuntime({ tasks, store, clock })
    const close = () => {
      runtime.close()
      store.close()
    }
    return { store, runtime, close }
  }
  let session = open()
  try {
    const { runId } = await session.runtime.start({ taskId: task.id, payload })
    while (true) {
      await session.runtime.idle()
      session.close()
      session = open()
      session.runtime.resume()
      const { runtime, store } = session
      await runtime.idle()
      const run = await runtime.get(runId)
      if (run.status === "completed") return { status: "completed", output: run.output! }
      if (run.status !== "running") return { status: "failed", error: run.error! }
      const wait = store.getOperations(runId).find((op) => op.status === "waiting" && op.token && events[op.eventId!])
      const answer = wait && events[wait.eventId!]!
      if (answer && "payload" in answer) await runtime.completeEvent(wait.token!, answer.payload)
      else if (answer) await runtime.failEvent(wait.token!, answer.error)
      else clock.advance()
    }
  } finally {
    session.close()
  }
}

describe("local engine on SQLite, restarted at every wait", () => {
  for (const testCase of conformanceCases) it(testCase.name, () => testCase.run(execute))
})

describe("SqliteStore", () => {
  it("lets only one process use a file", () => {
    const file = newFile()
    const first = new SqliteStore(file)
    expect(() => new SqliteStore(file)).toThrow("already running")
    first.close()
    new SqliteStore(file).close()
  })

  it("stores log data that JSON can't hold", () => {
    const store = new SqliteStore(newFile())
    const data: Record<string, unknown> = { big: 5n, error: new TypeError("bad") }
    data.self = data
    store.addLog({ runId: "r", at: 1, level: "info", message: "m", data })
    expect(store.getLogs("r")[0]!.data).toMatchObject({ big: "5n", error: { name: "TypeError", message: "bad" } })
    store.close()
  })
})
