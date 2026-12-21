import { describe, it } from "vitest"
import { type ConformanceOutcome, type ConformanceRequest, conformanceCases } from "../src/conformance/index.ts"
import { LocalRuntime, MemoryStore, VirtualClock } from "../src/local/index.ts"

async function execute({ task, tasks, payload, events }: ConformanceRequest): Promise<ConformanceOutcome> {
  const store = new MemoryStore()
  const clock = new VirtualClock()
  const runtime = new LocalRuntime({ tasks, store, clock })
  try {
    const { runId } = await runtime.start({ taskId: task.id, payload })
    while (true) {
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
    runtime.close()
  }
}

describe("local engine", () => {
  for (const testCase of conformanceCases) it.concurrent(testCase.name, () => testCase.run(execute))
})
