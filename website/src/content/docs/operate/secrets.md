---
title: Configuration and secrets
description: Give deployed tasks their settings, and keep secrets out of run records.
---

## Environment variables

List the names in `portask.config.ts`:

```ts title="portask.config.ts"
import { defineConfig } from "portask"

export default defineConfig({
  app: "shop",
  env: ["DATABASE_URL", "MAIL_FROM"],
})
```

`portask deploy` copies their values from your shell or `.env` to every function. If one is missing, it stops before
changing anything. A changed value counts as a change, so deploy again to roll it out. Active runs keep the values they
started with.

For a value that only one task needs, use `environment`:

```ts title="src/tasks/export.ts"
import type {} from "@portask/aws"
import { task } from "portask"

export const exportOrders = task({
  id: "export-orders",
  platform: { aws: { environment: { BUCKET: "shop-exports" } } },
  run: async () => {},
})
```

Lambda allows 4 KB for all of a function's variables together and reserves some names, such as `AWS_REGION`. A deploy checks
both first.

## Secrets

Lambda encrypts environment variables, but anyone who may read the function's configuration can see them. For a password or
an API key that matters, store it in AWS Secrets Manager or Parameter Store and read it **inside the step that uses it**:

```ts title="src/tasks/sync.ts" no-check
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager"
import { task } from "portask"

const secrets = new SecretsManagerClient()

async function readSecret(id: string): Promise<string> {
  const { SecretString } = await secrets.send(new GetSecretValueCommand({ SecretId: id }))
  return SecretString!
}

export const sync = task({
  id: "sync",
  run: async (_, ctx) => {
    await ctx.step("sync", async () => {
      const key = await readSecret("shop/api-key")
      const response = await fetch("https://api.example.com/sync", { headers: { authorization: `Bearer ${key}` } })
      if (!response.ok) throw new Error(`The API answered ${response.status}`)
    })
  },
})
```

The tasks' role needs `secretsmanager:GetSecretValue` for that secret. [Permissions](/portask/operate/permissions/) shows how
to add a policy.

:::danger
Don't return a secret from a step and don't pass one as input. Inputs, results, errors and event payloads are recorded for
the run's retention period.
:::

## Personal data

The same goes for data about people: whatever a step returns stays readable until
[`retentionDays`](/portask/reference/aws/) after the run has ended. Return IDs, and load the details in the step that needs
them.
