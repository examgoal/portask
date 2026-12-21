---
title: Local development
description: Run tasks on your machine with portask dev, and look inside them with the dashboard.
---

```sh
npx portask dev
```

`portask dev` runs your tasks on this machine, with real time and real retries. It needs no AWS account. Runs are kept in
`.portask/`, so they survive a restart.

## The dashboard

Open `http://127.0.0.1:4400`. You can:

- start a task, with its input checked against the schema
- follow a run step by step, with attempts, errors, results and logs
- answer an event that a run is waiting for
- cancel a run

The server only listens on your own machine and refuses requests from other websites.

## Reloading

Task files, and everything they import from your project or workspace, are reloaded when you save them. If a file doesn't
build, the last working version keeps running and the dashboard shows the error. A change to `portask.config.ts` or `.env`
needs a restart.

A reload runs the top level of your files again. If they open something there, such as a database pool, keep it on
`globalThis` so that there is only one:

```ts
const shared = globalThis as { pool?: Set<string> }
export const pool = (shared.pool ??= new Set())
```

A run that is waiting continues on your **latest** code. If you reorder a task's steps while one of its runs waits, that
run fails with a `NonDeterminismError`. So does a run whose new code leaves out a recorded step. Start a new one. On AWS this can't happen, because a run stays on the version it
started with.

## Environment variables

Every command reads `.env` in the folder of your `portask.config.ts`. Variables that are already set win over the file.

## Use it from your app

Point the client at the dev server:

```ts
import { createClient, devServer } from "portask"
import type * as tasks from "./tasks"

const client = createClient<typeof tasks>(devServer())
```

`devServer()` reads the `PORTASK_DEV_URL` variable, or uses `http://127.0.0.1:4400`.

## Schedules

Scheduled tasks start at their time while `portask dev` runs. Turn that off with `--no-schedules`. To test one, start it
from the dashboard.

## Start fresh

Stop the server and delete `.portask/`. Your version control should ignore this folder, and portask writes a
`.gitignore` into it that does so.
