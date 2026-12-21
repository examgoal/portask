import { HttpError, http, queue, subscribe, topic } from "portask"
import { z } from "zod"
import * as services from "../services.ts"
import { onboardUser } from "../tasks/onboarding.ts"

/** Published once. Everything that wants to know subscribes to it. */
export const userSignedUp = topic({ id: "user-signed-up", schema: z.object({ userId: z.string() }) })

export const getUser = http({
  id: "get-user",
  route: "GET /users/{id}",
  run: ({ params }) => {
    const user = services.findUser(params.id)
    if (!user) throw new HttpError(404, `There is no user ${params.id}`)
    return user
  },
})

/** Answers at once. The onboarding takes days, so a durable task does it. */
export const signUp = http({
  id: "sign-up",
  route: "POST /signups",
  body: z.object({ userId: z.string() }),
  run: async ({ body: { userId } }, ctx) => {
    const run = await ctx.start(onboardUser, { userId }, { idempotencyKey: `onboard-${userId}` })
    await ctx.publish(userSignedUp, { userId })
    return Response.json({ runId: run.id }, { status: 202 })
  },
})

export const countSignup = subscribe({
  id: "count-signup",
  topic: userSignedUp,
  run: ({ userId }, ctx) => ctx.log.info("One more user", { userId }),
})

export const makeAvatar = subscribe({
  id: "make-avatar",
  topic: userSignedUp,
  run: ({ userId }, ctx) => ctx.send(drawAvatar, { userId, size: 256 }),
})

/** Works through its messages at its own pace, and tries failed ones again. */
export const drawAvatar = queue({
  id: "draw-avatar",
  schema: z.object({ userId: z.string(), size: z.number().int().positive() }),
  concurrency: 2,
  retry: { maxAttempts: 3, initialDelay: "2s" },
  run: ({ userId, size }, ctx) => {
    // The first try fails, to show a retry in the dashboard.
    if (ctx.attempt === 1) throw new Error("The image service is busy")
    ctx.log.info("Drew an avatar", { userId, size })
  },
})
