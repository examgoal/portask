// The tasks that samples refer to when a page doesn't define them itself.
import { event, task } from "portask"
import { z } from "zod"

export { sendEmail } from "./email"
export { resize } from "./resize"

export const approval = event({ id: "approval", schema: z.object({ ok: z.boolean() }) })

export const onboard = task({
  id: "onboard-user",
  input: z.object({ userId: z.string() }),
  run: async () => ({ status: "onboarded" }) as { status: "onboarded" | "rejected" },
})
