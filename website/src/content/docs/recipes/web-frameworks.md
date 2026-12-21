---
title: Use it in a web framework
description: Start tasks from Next.js, Hono, Express and others, in development and production.
sidebar:
  order: 6
---

The client is a plain object that makes HTTP requests, so it works in any server code. Create it once:

```ts title="src/portask.ts"
import { aws } from "@portask/aws"
import { createClient, devServer } from "portask"
import type * as tasks from "./tasks"

export const client = createClient<typeof tasks>(
  process.env.PORTASK_STAGE ? aws({ app: "shop", stage: process.env.PORTASK_STAGE }) : devServer(),
)
```

Set `PORTASK_STAGE=prod` where your app is deployed. Without it, the client talks to `portask dev` on your machine.

## Start a task and show its progress

This works in Next.js route handlers, Hono and everything else that uses the standard `Request`:

```ts title="src/app/api/onboard/route.ts"
import { client } from "../../../portask"

export async function POST(request: Request): Promise<Response> {
  const { userId } = (await request.json()) as { userId: string }
  const run = await client.trigger("onboard-user", { userId }, { idempotencyKey: userId })
  return Response.json({ runId: run.id }, { status: 202 })
}

export async function GET(request: Request): Promise<Response> {
  const runId = new URL(request.url).searchParams.get("runId") ?? ""
  const run = await client.runs.get(runId)
  return Response.json({ status: run.status })
}
```

Answer right away with the run's ID and let the page ask for the status. A request that waits for a task holds a connection
open and may be cut off.

:::caution
Check that the signed-in user may see the run before you return anything about it. Save the run's ID with the user when you
start it, for example.
:::

## Credentials on Vercel and other hosts

Outside AWS, your app needs credentials for the [client's permissions](/portask/operate/permissions/#for-your-app). Prefer a
host's OpenID Connect integration with AWS over long-lived keys. If you need to pass credentials yourself, give `aws` your own
`LambdaClient`:

```ts no-check
import { LambdaClient } from "@aws-sdk/client-lambda"
import { aws } from "@portask/aws"

const lambda = new LambdaClient({ region: "eu-west-1", credentials: yourProvider })
const transport = aws({ app: "shop", stage: "prod", lambda })
```

## Monorepos

Tasks can import TypeScript from other packages of your workspace. `portask dev` and `portask deploy` bundle them, and `dev`
reloads when they change.
