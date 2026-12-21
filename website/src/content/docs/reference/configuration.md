---
title: portask.config.ts
description: Every option of the config file.
---

```ts title="portask.config.ts"
import type {} from "@portask/aws" // types the "aws" settings
import { defineConfig } from "portask"

export default defineConfig({
  app: "shop",
  tasks: ["src/tasks/**/*.ts"],
  functions: ["src/functions/**/*.ts"],
  http: { cors: { origins: ["https://shop.example"] } },
  env: ["DATABASE_URL"],
  platform: { aws: { memory: 1024 } },
})
```

| Option      | Default                     |                                                                                                   |
| ----------- | --------------------------- | ------------------------------------------------------------------------------------------------- |
| `app`       | required                    | Names your project. 1 to 30 lowercase letters, digits and `-`, starting with a letter             |
| `tasks`     | `["src/tasks/**/*.ts"]`     | Files that export tasks, as globs relative to the config file                                     |
| `functions` | `["src/functions/**/*.ts"]` | Files that export [functions](/portask/functions/overview/), topics and queues                     |
| `http`      | `{}`                        | `cors: { origins, headers?, credentials? }` for [endpoints](/portask/functions/http/#call-it-from-a-web-page) |
| `env`       | `[]`                        | Names of [environment variables](/portask/operate/secrets/) to copy to what you deploy            |
| `platform`  | `{}`                        | Default platform settings for every task and function, such as [`aws`](/portask/reference/aws/)   |

:::caution
`app` is part of the name of everything you deploy. Changing it deploys a second copy and leaves the first one running.
Destroy the old stages first, with the old name.
:::

Files that end in `.test.ts`, `.spec.ts` or `.d.ts` are skipped. All exported tasks, functions, topics and
queues count, whatever the export is called. The same one can be exported from several files, but two different ones can't share
an ID. `tasks` and `functions` only say where to look, so a file can export both kinds.

The file can also be `portask.config.js`, `.mjs` or `.mts`. Commands look for it in the current folder and then in its
parents. Variables from a `.env` file next to it are loaded first, so the config can use them.
