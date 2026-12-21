import { fn } from "portask"
import { z } from "zod"

/** A plain function: called from your app, and gives back its result. */
export const addTax = fn({
  id: "add-tax",
  input: z.object({ net: z.number(), rate: z.number().default(0.19) }),
  run: ({ net, rate }) => ({ net, tax: Math.round(net * rate * 100) / 100 }),
})

export const cleanUp = fn({
  id: "clean-up",
  schedule: { cron: "0 3 * * *", timezone: "Europe/Berlin" },
  run: (_, ctx) => ctx.log.info("Nothing to clean up"),
})
