// How the rest of your app talks to tasks. The type-only import keeps task code out of its bundle.
import { aws } from "@portask/aws"
import { createClient, devServer } from "portask"
import type * as tasks from "./tasks/onboarding.ts"

const stage = process.env.STAGE
const client = createClient<typeof tasks>(stage ? aws({ app: "shop", stage }) : devServer())

const run = await client.trigger("onboard-user", { userId: "u1" }, { idempotencyKey: "onboard-u1" })
console.log("started", run.id)

const result = await client.runs.get(run)
if (result.status === "completed") console.log(result.output.status)
else console.log(result.status)
