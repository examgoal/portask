import { task } from "portask"
import * as services from "../services.ts"

export const dailyReport = task({
  id: "daily-report",
  schedule: { cron: "0 9 * * 1-5", timezone: "Europe/Berlin" },
  platform: { aws: { memory: 1024, timeout: 600 } },
  run: async (_, ctx) => {
    const shops = await ctx.step("list shops", () => services.listShops())
    const totals = await ctx.map(
      "sum up",
      shops,
      (shop, ctx) => ctx.step("read orders", () => services.sumOrders(shop)),
      {
        concurrency: 2,
      },
    )
    const day = ctx.run.scheduledAt ?? (await ctx.now())
    return { day, total: totals.reduce((sum, value) => sum + value, 0) }
  },
})
