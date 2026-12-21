import { task } from "portask"
import { z } from "zod"

export const sendEmail = task({
  id: "send-email",
  input: z.object({ to: z.string() }),
  run: async ({ to }, ctx) => ctx.step("send", async () => ({ id: await mailer.send(to) })),
})
