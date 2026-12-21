// The functions that samples refer to when a page doesn't define them itself.
import { fn, queue, topic } from "portask"
import { z } from "zod"

export const orderPaid = topic({ id: "order-paid", schema: z.object({ orderId: z.string() }) })

export const makeThumbnail = queue({ id: "make-thumbnail", schema: z.object({ url: z.string() }), run: () => {} })

export const convert = fn({
  id: "convert",
  input: z.object({ html: z.string() }),
  run: ({ html }) => ({ text: html }),
})
