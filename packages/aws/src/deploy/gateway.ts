import {
  type Api,
  CreateApiCommand,
  CreateIntegrationCommand,
  CreateRouteCommand,
  CreateStageCommand,
  DeleteApiCommand,
  DeleteCorsConfigurationCommand,
  DeleteIntegrationCommand,
  DeleteRouteCommand,
  GetApisCommand,
  GetIntegrationsCommand,
  GetRoutesCommand,
  GetStageCommand,
  type Integration,
  type Route,
  UpdateApiCommand,
  UpdateRouteCommand,
} from "@aws-sdk/client-apigatewayv2"
import type { AnyHttp, HttpConfig } from "portask"
import { CORS_METHODS, corsHeaders } from "portask/adapter"
import { resourcePrefix } from "../naming.ts"
import { type Cloud, type ExistingFunction, permissionId } from "./cloud.ts"
import { type DesiredFunction, isOurs, resourceGroup, tagsFor } from "./desired.ts"
import { allPages, ifAllowed, orMissing, type Part, type Step, sameJson } from "./steps.ts"

const STAGE = "$default"
const PRINCIPAL = "apigateway.amazonaws.com"
/** The longest that API Gateway waits for a function. */
const TIMEOUT_MS = 30_000
const CORS_MAX_AGE_S = 3_600
const CONFLICT_WAIT_MS = 30_000

interface ExistingApi {
  api: Api
  hasStage: boolean
  routes: Route[]
  integrations: Integration[]
}

export interface HttpFunction {
  desired: DesiredFunction
  fn: AnyHttp
}

/** One HTTP API for the whole stage, so that its address never changes. */
export async function planApi(
  cloud: Cloud,
  functions: readonly HttpFunction[],
  cors: HttpConfig["cors"],
  deployed: ReadonlyMap<string, ExistingFunction>,
): Promise<Part & { url: () => string | undefined }> {
  const needed = functions.length > 0
  const client = cloud.clients.api
  const name = resourceGroup(cloud.target)
  const existing = await ifAllowed(needed, () => readApi(cloud), undefined)
  let api: Pick<Api, "ApiId" | "ApiEndpoint"> | undefined = existing?.api
  const url = () => (needed ? api?.ApiEndpoint : undefined)

  const none: Part = { resources: [], connections: [], disconnections: [], leftovers: [] }
  const reaches = (integration: Integration | undefined, { name }: DesiredFunction) =>
    integration?.IntegrationUri?.includes(cloud.aliasArn(name)) ?? false
  const callersOf = (ApiId: string) => cloud.arn("execute-api", `${ApiId}/*`)
  /** Changes deploy the API by themselves, and API Gateway refuses others until that is done. */
  const change = <T>(run: () => Promise<T>) =>
    cloud.retryWhile(
      ({ name, message }, waited) =>
        name === "ConflictException" && !/already exists/i.test(message) && waited < CONFLICT_WAIT_MS,
      run,
    )
  const ours = cloud.functionArn(resourcePrefix(cloud.target))
  const integrationOf = (route: Route) =>
    existing?.integrations.find(({ IntegrationId }) => route.Target === `integrations/${IntegrationId}`)

  // Routes that were added by hand, for something else, stay.
  const routes = (existing?.routes ?? []).filter((route) => integrationOf(route)?.IntegrationUri?.includes(ours))
  const matched = new Set<Route>()
  const connections = functions.map(({ desired, fn }): Step => {
    const key = routeKey(fn)
    const route = routes.find(({ RouteKey }) => shapeOf(RouteKey!) === shapeOf(key))
    if (route) matched.add(route)
    const same = route?.RouteKey === key && reaches(integrationOf(route), desired)
    const isAllowed =
      existing && deployed.get(desired.name)?.permissions.has(permissionId(PRINCIPAL, callersOf(existing.api.ApiId!)))
    const item = { kind: "route" as const, name: key, note: desired.id }
    if (same && isAllowed) return { change: { ...item, action: "keep" } }
    return {
      change: { ...item, action: route ? "update" : "create" },
      async run() {
        const ApiId = api!.ApiId!
        await cloud.permit(desired.name, PRINCIPAL, callersOf(ApiId))
        let id = existing?.integrations.find((integration) => reaches(integration, desired))?.IntegrationId
        id ??= (
          await change(() =>
            client.send(
              new CreateIntegrationCommand({
                ApiId,
                IntegrationType: "AWS_PROXY",
                IntegrationUri: cloud.integrationUri(desired.name),
                PayloadFormatVersion: "2.0",
                TimeoutInMillis: TIMEOUT_MS,
              }),
            ),
          )
        ).IntegrationId
        const settings = { ApiId, RouteKey: key, Target: `integrations/${id}` }
        await change(async () => {
          if (route) await client.send(new UpdateRouteCommand({ ...settings, RouteId: route.RouteId! }))
          else await client.send(new CreateRouteCommand(settings))
        })
      },
    }
  })

  const disconnections = routes
    .filter((route) => !matched.has(route))
    .map((route): Step => {
      const integration = integrationOf(route)!
      const isUsed = functions.some(({ desired }) => reaches(integration, desired))
      return {
        change: { action: "delete", kind: "route", name: route.RouteKey! },
        async run() {
          const ApiId = api!.ApiId!
          await change(() => orMissing(client.send(new DeleteRouteCommand({ ApiId, RouteId: route.RouteId! }))))
          if (isUsed) return
          const { IntegrationId } = integration
          await change(() =>
            orMissing(client.send(new DeleteIntegrationCommand({ ApiId, IntegrationId: IntegrationId! }))),
          )
        },
      }
    })
  if (!needed) {
    if (!existing) return { ...none, url }
    const { ApiId } = existing.api
    const item = { action: "delete", kind: "api", name, note: "its address is lost for good" } as const
    const run = async () => void (await change(() => orMissing(client.send(new DeleteApiCommand({ ApiId: ApiId! })))))
    return { ...none, disconnections, leftovers: [{ change: item, run }], url }
  }

  const wantedCors = cors && {
    AllowOrigins: cors.origins,
    AllowMethods: CORS_METHODS,
    AllowHeaders: corsHeaders(cors),
    AllowCredentials: cors.credentials ?? false,
    MaxAge: CORS_MAX_AGE_S,
  }
  const sameCors = wantedCors
    ? sameJson(
        JSON.stringify({ AllowCredentials: false, ...withoutEmptyLists(existing?.api.CorsConfiguration) }),
        JSON.stringify(wantedCors),
      )
    : !existing?.api.CorsConfiguration
  const createStage = (ApiId: string) =>
    client.send(new CreateStageCommand({ ApiId, StageName: STAGE, AutoDeploy: true, Tags: tagsFor(cloud.target) }))
  const resource: Step = !existing
    ? {
        change: { action: "create", kind: "api", name },
        async run() {
          const created = await client.send(
            new CreateApiCommand({
              Name: name,
              ProtocolType: "HTTP",
              Description: `The http functions of ${cloud.target.app}/${cloud.target.stage}, by portask`,
              Tags: tagsFor(cloud.target),
              ...(wantedCors && { CorsConfiguration: wantedCors }),
            }),
          )
          await createStage(created.ApiId!)
          api = created
        },
      }
    : existing.hasStage && sameCors
      ? { change: { action: "keep", kind: "api", name } }
      : {
          change: { action: "update", kind: "api", name },
          async run() {
            const ApiId = existing.api.ApiId!
            if (!existing.hasStage) await createStage(ApiId)
            if (sameCors) return
            if (wantedCors) await client.send(new UpdateApiCommand({ ApiId, CorsConfiguration: wantedCors }))
            else await client.send(new DeleteCorsConfigurationCommand({ ApiId }))
          },
        }
  return { resources: [resource], connections, disconnections, leftovers: [], url }
}

/** Names of APIs aren't unique, so the tags say which one is ours. */
async function readApi({ clients: { api: client }, target }: Cloud): Promise<ExistingApi | undefined> {
  const apis = await allPages(async (NextToken) => {
    const page = await client.send(new GetApisCommand({ ...(NextToken && { NextToken }) }))
    return { items: page.Items, next: page.NextToken }
  })
  const api = apis.find(({ Tags }) => isOurs(Tags ?? {}, target))
  if (!api) return undefined
  const ApiId = api.ApiId!
  const [stage, routes, integrations] = await Promise.all([
    orMissing(client.send(new GetStageCommand({ ApiId, StageName: STAGE }))),
    allPages(async (NextToken) => {
      const page = await client.send(new GetRoutesCommand({ ApiId, ...(NextToken && { NextToken }) }))
      return { items: page.Items, next: page.NextToken }
    }),
    allPages(async (NextToken) => {
      const page = await client.send(new GetIntegrationsCommand({ ApiId, ...(NextToken && { NextToken }) }))
      return { items: page.Items, next: page.NextToken }
    }),
  ])
  return { api, hasStage: stage !== undefined, routes, integrations }
}

/** Leaves out the settings that nobody made, which AWS may list as empty. */
const withoutEmptyLists = (settings: object | undefined): object =>
  Object.fromEntries(Object.entries(settings ?? {}).filter(([, value]) => !Array.isArray(value) || value.length > 0))

const routeKey = ({ route }: AnyHttp): string => (route === "*" ? "$default" : route)

/** Only the names of parameters may differ between keys of one shape. API Gateway refuses to have both. */
const shapeOf = (key: string): string => key.replace(/\{\w+(\+?)\}/g, "{$1}")
