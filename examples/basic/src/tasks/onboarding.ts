import { event, NonRetryableError, task } from "portask"
import { z } from "zod"
import * as services from "../services.ts"

/** Someone's answer to a question. A task waits for it, for days if need be. */
export const approval = event({
  id: "approval",
  schema: z.object({ approved: z.boolean(), note: z.string().optional() }),
})

export const sendEmail = task({
  id: "send-email",
  input: z.object({ to: z.email(), subject: z.string() }),
  retry: { maxAttempts: 5, initialDelay: "1s" },
  run: async ({ to, subject }, ctx) => {
    const messageId = await ctx.step("send", ({ attempt }) => services.sendMail(to, subject, attempt))
    return { messageId }
  },
})

export const onboardUser = task({
  id: "onboard-user",
  input: z.object({ userId: z.string() }),
  run: async ({ userId }, ctx) => {
    const user = await ctx.step("load user", () => {
      const found = services.findUser(userId)
      if (!found) throw new NonRetryableError(`There is no user ${userId}`)
      return found
    })

    await ctx.sleep("cool off", "10s")

    const { approved, note } = await ctx.waitForEvent("manager", approval, {
      timeout: "7d",
      notify: (token) => services.askManager(user, token),
    })
    if (!approved) return { status: "rejected" as const, note }

    const [email, crmId] = await ctx.all("welcome", [
      (ctx) => ctx.call(sendEmail, { to: user.email, subject: `Welcome, ${user.name}` }),
      (ctx) => ctx.step("add to CRM", () => services.addToCrm(user)),
    ])
    ctx.log.info("Onboarded", { userId, crmId })
    return { status: "onboarded" as const, messageId: email.messageId, joined: user.createdAt }
  },
})
