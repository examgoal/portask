---
title: Parallel work
description: Run branches at the same time with ctx.all and ctx.map.
---

```ts
const [mail, crmId] = await ctx.all("welcome", [
  (ctx) => ctx.call(sendEmail, { to: user.email }),
  (ctx) => ctx.step("crm", () => crm.add(user)),
])
```

```ts
const totals = await ctx.map("totals", shops, (shop, ctx) => ctx.step("sum", () => sumOrders(shop)), {
  concurrency: 10,
})
```

Results come back in the order of the branches or items. `concurrency` limits how many run at once. The default is all.

:::caution
Each branch has to use the `ctx` that **it is given**, not the one outside. Naming both `ctx` as above makes that the
natural thing to do.
:::

## When a branch fails

The others stop, and the first error is thrown. Tasks that they called keep running. To let every branch finish, catch inside it:

```ts
const results = await ctx.map("sync", shops, async (shop, ctx) => {
  try {
    await ctx.step("sync shop", () => syncShop(shop))
    return { shop, ok: true }
  } catch (error) {
    return { shop, ok: false, reason: (error as Error).message }
  }
})
```

## Keep items in the same order

Branches are matched to their records by position. If `items` comes from outside the task, load it in a step, so that a
replay sees the same items in the same order.

## Why not `Promise.all`?

Operations are matched to their records by order. With `Promise.all` that order could change between replays, so portask
throws a `TaskUsageError`. Inside a **step**, `Promise.all` is fine:

```ts
const [user, orders] = await ctx.step("load", () => Promise.all([db.users.get(id), db.orders.listFor(id)]))
```

## Many items

All branches of a run share one Lambda function while they compute, so `ctx.map` suits I/O such as API calls. For heavy
work, make it a task of its own and use `ctx.call` in the branches. Each call then gets its own machine.

A run can have up to 30,000 operations, and each branch, step and call counts. [Large batches](/portask/recipes/batches/)
shows how to go further.
