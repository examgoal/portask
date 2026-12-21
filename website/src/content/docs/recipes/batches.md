---
title: Work through a large batch
description: Process a million rows without reaching the limits of one run.
sidebar:
  order: 4
---

One run can have 30,000 operations. For more items, or for heavy work per item, split the work: one task reads the IDs page
by page, and another handles one page.

```ts title="src/tasks/reindex.ts"
import { task } from "portask"
import { z } from "zod"
import { indexProducts, listProductIds } from "../lib/products"

const PAGE_SIZE = 500

export const reindexPage = task({
  id: "reindex-page",
  input: z.object({ ids: z.array(z.string()) }),
  // One step for the whole page. Indexing the same product twice does no harm.
  run: async ({ ids }, ctx) => ctx.step("index", () => indexProducts(ids)),
})

export const reindex = task({
  id: "reindex",
  run: async (_, ctx) => {
    let total = 0
    let after: string | undefined
    while (true) {
      const cursor = after
      const pages = await ctx.step("list", async () => {
        const ids = await listProductIds({ after: cursor, limit: 10 * PAGE_SIZE })
        return Array.from({ length: Math.ceil(ids.length / PAGE_SIZE) }, (_, index) =>
          ids.slice(index * PAGE_SIZE, (index + 1) * PAGE_SIZE),
        )
      })
      const counts = await ctx.map("pages", pages, (ids, ctx) => ctx.call(reindexPage, { ids }), { concurrency: 5 })
      total += counts.reduce((sum, count) => sum + count, 0)
      if (pages.length < 10) return { total }
      after = pages.at(-1)?.at(-1)
    }
  },
})
```

```ts title="src/lib/products.ts"
export declare function listProductIds(page: { after: string | undefined; limit: number }): Promise<string[]>
/** Returns how many were indexed. */
export declare function indexProducts(ids: string[]): Promise<number>
```

- `concurrency` keeps the search index from being flooded.
- Each page is a run of its own, with its own retries, memory and time limit.
- If the process stops, the run continues after the last page that is done.
- With 500 IDs per page, a million products take about 2,000 calls and 200 lists, far below the limit.

`after` is set outside a step from a recorded result, so it has the same value on every replay.

## Keep going when one item fails

A failed page fails the whole run. To collect failures instead, [catch inside the
branch](/portask/write/parallel/#when-a-branch-fails).
