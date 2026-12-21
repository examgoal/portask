import { createTestRunner } from "portask/testing"
import { describe, expect, it } from "vitest"
import { drawAvatar, getUser, makeAvatar, signUp } from "../src/functions/signup.ts"

describe("signing up", () => {
  it("answers at once, starts the onboarding and tells everyone", async () => {
    const runner = createTestRunner()
    const response = await runner.request(signUp, { body: { userId: "u1" } })
    expect(response.status).toBe(202)
    expect(runner.outbox).toMatchObject({
      started: [{ task: "onboard-user", input: { userId: "u1" } }],
      published: [{ topic: "user-signed-up", message: { userId: "u1" } }],
    })
  })

  it("refuses a body without a user", async () => {
    const response = await createTestRunner().request(signUp, { body: {} as never })
    expect(response.status).toBe(400)
  })

  it("knows who doesn't exist", async () => {
    const response = await createTestRunner().request(getUser, { params: { id: "nobody" } })
    expect(response.status).toBe(404)
  })

  it("draws the avatar on the second try", async () => {
    const runner = createTestRunner()
    await runner.deliver(makeAvatar, { userId: "u1" })
    const message = { userId: "u1", size: 256 }
    expect(runner.outbox.sent).toMatchObject([{ queue: "draw-avatar", message }])

    expect(await runner.deliver(drawAvatar, message)).toMatchObject({ status: "retrying" })
    expect(await runner.deliver(drawAvatar, message, { attempt: 2 })).toMatchObject({ status: "completed" })
  })
})
