import { task } from "portask"

export const hello = task({ id: "hello", run: async () => "hi" })
export const helloEdited = task({ id: "hello", run: async () => "hi there" })
export const nightly = task({
  id: "nightly",
  schedule: { cron: "0 2 * * 1-5", timezone: "Europe/Berlin" },
  run: async (_, ctx) => ctx.start(hello),
})
