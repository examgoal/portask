import path from "node:path"
import type { AnyFunction } from "portask"
import { type DeployOptions, planDeploy } from "../src/deploy/index.ts"
import { FakeAws } from "./fake-aws.ts"
import * as fixtures from "./fixtures/functions.ts"

export const target = { app: "shop", stage: "prod" }
export const file = path.join(import.meta.dirname, "fixtures/functions.ts")
export const byName: { [K in keyof typeof fixtures]: (typeof fixtures)[K] } = { ...fixtures }
export const pick = (...names: (keyof typeof fixtures)[]) =>
  names.map((exportName) => ({ file, exportName, fn: byName[exportName] as AnyFunction }))
export const all = ["getOrder", "rest", "receipt", "jobs", "upload", "alarm", "legacy", "report"] as const
const topics = [fixtures.paid]

export let cloud: FakeAws
export const plan = (options: Partial<DeployOptions>) =>
  planDeploy(
    { target, root: path.dirname(import.meta.dirname), topics, clients: cloud.clients, ...options },
    async () => {},
  )
export const deploy = async (options: Partial<DeployOptions>) => {
  const next = await plan(options)
  await next.apply()
  return next
}
export const summary = (changes: { action: string; kind: string; name: string }[]) =>
  changes.filter(({ action }) => action !== "keep").map(({ action, kind, name }) => `${action} ${kind} ${name}`)
export const arn = (name: string) => `arn:aws:lambda:eu-west-1:123456789012:function:shop_prod_${name}:live`
export const api = () => [...cloud.apis.values()][0]!
/** Which function each route reaches. */
export const routes = () =>
  Object.fromEntries(
    api().routes.map(({ RouteKey, Target }) => {
      const { IntegrationUri } = api().integrations.find((item) => Target === `integrations/${item.IntegrationId}`)
      return [RouteKey, /function:shop_prod_(.+):live\/invocations$/.exec(IntegrationUri)![1]]
    }),
  )

/** Starts each test with an empty account. */
export function newAccount(): void {
  cloud = new FakeAws()
  // Theirs, which `legacy` works through.
  cloud.queues.set("legacy", { attributes: { VisibilityTimeout: "60" }, tags: {} })
}
