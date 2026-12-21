---
title: Protect an endpoint
description: Check who is calling before an HTTP function does anything.
sidebar:
  order: 3
---

An [endpoint](/portask/functions/http/) is open to everyone who knows its address. A wrapper around `run` keeps the check in one
place:

```ts title="src/lib/auth.ts"
import { type FunctionContext, HttpError } from "portask"

/** Runs `handler` only for signed-in users, and tells it who they are. */
export const withUser =
  <Input extends { request: Request }, Result>(
    handler: (input: Input & { userId: string }, ctx: FunctionContext) => Promise<Result>,
  ) =>
  async (input: Input, ctx: FunctionContext): Promise<Result> => {
    const token = input.request.headers.get("authorization")?.replace(/^Bearer /, "")
    const userId = token && (await verify(token))
    if (!userId) throw new HttpError(401, "Sign in first")
    return handler({ ...input, userId }, ctx)
  }

/** With the library of your identity provider. Resolves with nothing if the token isn't valid. */
declare function verify(token: string): Promise<string | undefined>
```

```ts title="src/functions/my-orders.ts"
import { http } from "portask"
import { withUser } from "../lib/auth"

export const myOrders = http({
  id: "my-orders",
  route: "GET /me/orders",
  run: withUser(async ({ userId }) => db.orders.listFor(userId)),
})
```

Being signed in isn't enough where an ID comes from the caller. Check that the order in `GET /orders/{id}` belongs to
`userId`, and answer `404` if it doesn't.

## For machines

For calls from your own servers, a shared secret does. Compare it in constant time:

```ts
import { createHash, timingSafeEqual } from "node:crypto"

const digest = (text: string) => createHash("sha256").update(text).digest()

export const isKey = (given: string | null): boolean =>
  timingSafeEqual(digest(given ?? ""), digest(process.env.API_KEY ?? crypto.randomUUID()))
```

If the callers have AWS credentials, use [`fn`](/portask/functions/events/#call-it-from-your-app) instead of an endpoint. AWS
then checks who is calling.

## Against floods

A request that you refuse still runs your function. API Gateway throttles an account at 10,000 requests per second by default,
which is a lot. You can set a lower rate for the API's `$default` stage in the API Gateway console, and cap a function's
[concurrency](/portask/operate/limits/#concurrency).
