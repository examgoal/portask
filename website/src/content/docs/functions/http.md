---
title: HTTP endpoints
description: Answer requests with typed path parameters, a validated body and ordinary Response objects.
---

```ts title="src/functions/orders.ts"
import { HttpError, http } from "portask"
import { z } from "zod"

export const getOrder = http({
  id: "get-order",
  route: "GET /orders/{id}",
  run: async ({ params }) => {
    const order = await db.orders.get(params.id)
    if (!order) throw new HttpError(404, "There is no such order")
    return order
  },
})

export const createOrder = http({
  id: "create-order",
  route: "POST /orders",
  body: z.object({ total: z.number().positive() }),
  run: async ({ body }) => {
    await db.orders.insert(body)
    return Response.json({ ok: true }, { status: 201 })
  },
})
```

```sh
npx portask dev
curl http://127.0.0.1:4401/orders/7
```

`portask dev` serves your endpoints on the port after the dashboard's. `portask deploy` puts all of a stage's endpoints behind
one API Gateway and prints its address. The address stays the same for as long as the stage has an endpoint.

:::danger[Endpoints are public]
Anyone who knows the address can call them. Check who is calling wherever it matters. [Protect an
endpoint](/portask/recipes/protect-endpoint/) shows how.
:::

## Routes

A route is a method and a path:

| Route                | Matches                                                                   |
| -------------------- | ------------------------------------------------------------------------- |
| `GET /orders`        | exactly this path                                                         |
| `GET /orders/{id}`   | one part in place of `{id}`, as `params.id`                               |
| `GET /files/{path+}` | everything from there on, as `params.path`. Only at the end               |
| `ANY /orders`        | every method that no other route takes                                    |
| `*`                  | every request that no other route takes. Without it, those get a `404`    |

If several match, fixed text wins over `{id}`, and that over `{path+}`. Two functions with the same route are an error, which
you see before anything is deployed.

`params` is typed from the route: `params.order` is a type error above.

## The request

| Property  |                                                                                                    |
| --------- | -------------------------------------------------------------------------------------------------- |
| `params`  | The variable parts of the path, decoded                                                            |
| `query`   | The query string. A name that is repeated gives an array. With a `query` schema, its output        |
| `body`    | The output of the `body` schema. It reads JSON and HTML forms. `undefined` without a schema        |
| `request` | The standard [`Request`](https://developer.mozilla.org/docs/Web/API/Request): headers, raw body, URL |

Values in a query string are text, so convert them in the schema:

```ts
import { http } from "portask"
import { z } from "zod"

export const listOrders = http({
  id: "list-orders",
  route: "GET /users/{id}/orders",
  query: z.object({ limit: z.coerce.number().max(100).default(20) }),
  run: async ({ params, query }) => (await db.orders.listFor(params.id)).slice(0, query.limit),
})
```

A request that doesn't match gets a `400` that says what is wrong, and `run` isn't called:

```json
{ "error": { "message": "Invalid query: limit: Too big", "details": [{ "path": "limit", "message": "Too big" }] } }
```

## The response

Return a [`Response`](https://developer.mozilla.org/docs/Web/API/Response) for full control over status, headers, cookies and
binary content. Anything else is sent as JSON, and nothing at all as an empty `204`.

Throw an `HttpError` to answer with an error. It takes `details` and `headers` too:

```ts no-check
throw new HttpError(429, "Slow down", { headers: { "retry-after": "10" } })
```

Any other error gives a plain `500`. The caller only sees "Internal server error". You find the message and stack in the
logs.

## Call it from a web page

Browsers refuse requests to another origin unless you allow it for your page's:

```ts title="portask.config.ts"
import { defineConfig } from "portask"

export default defineConfig({
  app: "shop",
  http: { cors: { origins: ["https://shop.example"] } },
})
```

`headers` adds request headers besides `content-type` and `authorization`. `credentials: true` allows cookies. API Gateway
answers for all endpoints, so an `Access-Control-…` header that a function sets has no effect. `portask dev` does the same.

## Use a router

One function can serve a whole app, for example with [Hono](https://hono.dev). Anything that takes a `Request` and returns a
`Response` fits:

```ts no-check
export const api = http({ id: "api", route: "*", run: ({ request }) => app.fetch(request) })
```

One function per endpoint gives you separate settings, logs and metrics. One for everything stays warm more easily.

## Your own domain

portask doesn't set up domains. Create a custom domain in API Gateway, with a certificate, and map it to the API
`<app>_<stage>`. Deploys leave the mapping alone.

## Limits

- **30 seconds.** API Gateway stops waiting after that, so `timeout` can't be higher. Start a [task](/portask/write/tasks/)
  for longer work and return its run ID.
- **6 MB** for a request or a response. For files, return a signed S3 link.
- **300 routes** in one API, unless AWS raises your limit.
- Responses are sent whole. Streaming isn't supported.
