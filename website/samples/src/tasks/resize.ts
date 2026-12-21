import { task } from "portask"
import { z } from "zod"

export const resize = task({
  id: "resize-image",
  input: z.object({ url: z.url(), width: z.number().default(800) }),
  run: async () => ({ key: "" }),
})
