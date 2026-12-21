import { createTestRunner } from "portask/testing"
import { describe, expect, it } from "vitest"
import { approval, onboardUser, sendEmail } from "../src/tasks/onboarding.ts"

describe("onboard-user", () => {
  it("welcomes the user once a manager approves", async () => {
    const runner = createTestRunner()
    runner.onEvent(approval, () => ({ approved: true }))
    runner.mockTask(sendEmail, () => ({ messageId: "m1" }))

    const result = await runner.run(onboardUser, { userId: "u1" })

    expect(result.unwrap()).toEqual({
      status: "onboarded",
      messageId: "m1",
      joined: new Date("2026-01-15T09:30:00Z"),
    })
    // The ten seconds of sleep took no real time.
    expect(result.elapsedMs).toBeGreaterThanOrEqual(10_000)
  })

  it("stops when the manager says no", async () => {
    const runner = createTestRunner()
    runner.onEvent(approval, () => ({ approved: false, note: "duplicate" }))
    const result = await runner.run(onboardUser, { userId: "u1" })
    expect(result.unwrap()).toEqual({ status: "rejected", note: "duplicate" })
  })
})
