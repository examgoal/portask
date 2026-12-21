import { type AnyFunction, type AnyTask, type AnyTopic, type HttpConfig, isFunction, PortaskError } from "portask"
import { checkRoutes } from "portask/adapter"
import { sourceOf } from "../events.ts"
import { assertTarget, type Location, resourcePrefix, type Target, topicName } from "../naming.ts"
import type { AwsOptions } from "../options.ts"
import { type Bundle, bundle, type TaskSource } from "./bundle.ts"
import { type Clients, Cloud, type ExistingFunction, type ExistingRole, type ExistingSchedule } from "./cloud.ts"
import {
  type DesiredFunction,
  type DesiredSchedule,
  describeFunction,
  describeSchedule,
  isOurs,
  type RoleNeeds,
  rolePolicy,
  vpcPolicyArn,
} from "./desired.ts"
import { type HttpFunction, planApi } from "./gateway.ts"
import {
  type DesiredMapping,
  type DesiredQueueFunction,
  type DesiredSubscription,
  planQueues,
  planTopics,
} from "./messaging.ts"
import { type DesiredRule, planRules } from "./rules.ts"
import { type Action, type Change, mapLimit, type Part, runSteps, type Step } from "./steps.ts"

export type { Location } from "../naming.ts"
export type { TaskSource } from "./bundle.ts"
export { type Clients, createClients } from "./cloud.ts"
export type { Action, Change } from "./steps.ts"

export interface DeployOptions {
  target: Target
  /** The project's root folder. */
  root: string
  tasks?: readonly (TaskSource & { task: AnyTask })[]
  functions?: readonly (TaskSource & { fn: AnyFunction })[]
  topics?: readonly AnyTopic[]
  /** The config's `http`. */
  http?: HttpConfig
  /** Environment variables for every task and function. */
  environment?: Record<string, string>
  /** Settings for every task and function, overridden by their own. */
  defaults?: AwsOptions
  /** Also delete what is deployed but no longer in the project. */
  prune?: boolean
  clients: Clients
}

export interface Plan {
  target: Target
  location: Location
  /** Every resource, including those that stay as they are. */
  changes: Change[]
  /** What is no longer in the project and stays because `prune` is off. */
  orphans: string[]
  /** Address of the `http` functions, if there are any. Known once they are deployed. */
  readonly url: string | undefined
  /** Carries the plan out. Calls `onDone` after each change. */
  apply(onDone?: (change: Change) => void): Promise<void>
}

interface Built {
  definition: AnyTask | AnyFunction
  desired: DesiredFunction
  bundle: Bundle
  schedule: DesiredSchedule | undefined
}

/** Compares the project with what is deployed. Reads from AWS but changes nothing. */
export async function planDeploy(options: DeployOptions, pause?: (ms: number) => Promise<void>): Promise<Plan> {
  const { target, root, tasks = [], functions = [], topics = [], http } = options
  const { environment = {}, defaults, prune = false, clients } = options
  assertTarget(target)
  checkRoutes(functions.flatMap(({ fn }) => (fn.kind === "http" ? [fn] : [])))

  const sources = [
    ...tasks.map(({ task, ...source }) => ({ definition: task, source })),
    ...functions.map(({ fn, ...source }) => ({ definition: fn, source })),
  ]
  const built = await mapLimit(sources, async ({ definition, source }): Promise<Built> => {
    const isPlain = isFunction(definition)
    const deadLetter = isPlain && (definition.platform.aws?.deadLetterArn ?? defaults?.deadLetterArn) !== undefined
    const settings = { app: target.app, stage: target.stage, ...(deadLetter && { deadLetter }) }
    const code = await bundle(source, isPlain ? "function" : "task", settings, root)
    const desired = describeFunction(definition, code, target, defaults, environment)
    return { definition, desired, bundle: code, schedule: describeSchedule(definition) }
  })

  const cloud = await Cloud.connect(clients, target, pause)
  // With a role of your own for everything, a deploy needs no access to IAM.
  const usesSharedRole = built.some(({ desired }) => !desired.role)
  const [deployed, role, schedules] = await Promise.all([
    cloud.listFunctions(),
    usesSharedRole ? cloud.getRole() : undefined,
    cloud.listSchedules(),
  ])
  const existing = new Map(deployed.map((item) => [item.name, item]))
  for (const { desired } of built) assertUsable(existing.get(desired.name), desired, target)

  const wanted = describeConnections(built, cloud)
  const names = new Set(built.map(({ desired }) => desired.name))
  const [api, ...others] = await Promise.all([
    planApi(cloud, wanted.http, http?.cors, existing),
    planTopics(cloud, topics, wanted.subscriptions, existing),
    planQueues(cloud, wanted.queues, wanted.mappings, names, existing, prune),
    planRules(cloud, wanted.rules, existing),
  ])
  const parts = join([...others, api])

  const removed = deployed.filter(({ name, tags, deleting }) => !deleting && !names.has(name) && isOurs(tags, target))
  const removedSchedules = (schedules ?? []).filter(
    ({ name }) => !built.some(({ schedule }) => schedule?.name === name),
  )

  // Resolved by the role's step, which runs before anything that needs it.
  let roleArn = role?.arn
  const roleFor = (desired: DesiredFunction) => desired.role ?? roleArn!

  // Functions that left the project still work off their queues, and unfinished runs still publish.
  const keeps = (kind: Change["kind"]) => !prune && parts.leftovers.some(({ change }) => change.kind === kind)
  const needs = {
    topics: topics.length > 0 || keeps("topic"),
    queues: wanted.queues.length > 0 || keeps("queue"),
    queueArns: wanted.mappings.map(({ queueArn }) => queueArn),
  }
  const roleStep = planRole(cloud, target, role, built, needs, (arn) => (roleArn = arn))
  const functionSteps = built.map(({ desired, bundle }) =>
    planFunction(cloud, existing.get(desired.name), desired, bundle, roleFor),
  )
  const scheduleSteps = built.flatMap(({ desired, schedule }) => {
    if (!schedule) return []
    const current = schedules?.find(({ name }) => name === schedule.name)
    return [planSchedule(cloud, current, schedule, desired, roleFor)]
  })
  // A schedule that outlives its definition would keep starting it, so it always goes.
  const oldSchedules = removedSchedules.map(({ name }) => deleteSchedule(cloud, name))
  const oldFunctions = removed.map((current) => deleteFunction(cloud, current))
  const leftovers = [...oldFunctions, ...parts.leftovers]

  return {
    target,
    location: cloud.location,
    changes: [
      ...roleStep,
      ...parts.resources,
      ...functionSteps,
      ...scheduleSteps,
      ...parts.connections,
      ...oldSchedules,
      ...parts.disconnections,
      ...(prune ? leftovers : []),
    ].map(({ change }) => change),
    orphans: prune ? [] : describeOrphans(leftovers),
    get url() {
      return api.url()
    },
    async apply(onDone) {
      const needsGroup = !schedules && scheduleSteps.length > 0
      await runSteps(roleStep, onDone)
      await runSteps(parts.resources, onDone)
      await runSteps(functionSteps, onDone)
      if (needsGroup) await cloud.createScheduleGroup()
      await runSteps(scheduleSteps, onDone)
      await runConnections(parts.connections, onDone)
      await runSteps(oldSchedules, onDone)
      await runConnections(parts.disconnections, onDone)
      if (!prune) return
      await runSteps(oldFunctions, onDone)
      await runSteps(parts.leftovers, onDone)
    },
  }
}

/** Removes everything that was deployed for an app and stage. */
export async function planDestroy(
  options: { target: Target; clients: Clients },
  pause?: (ms: number) => Promise<void>,
): Promise<Plan> {
  const { target, clients } = options
  assertTarget(target)
  const cloud = await Cloud.connect(clients, target, pause)
  // A project that wants nothing: then all of it is left over.
  const [functions, role, schedules] = await Promise.all([
    cloud.listFunctions(),
    cloud.getRole(),
    cloud.listSchedules(),
  ])
  const existing = new Map(functions.map((item) => [item.name, item]))
  const services = await Promise.all([
    planTopics(cloud, [], [], existing),
    planQueues(cloud, [], [], new Set(), existing, true),
    planRules(cloud, [], existing),
    planApi(cloud, [], undefined, existing),
  ])
  const parts = join(services)
  const ours = functions.filter(({ tags }) => isOurs(tags, target))
  // A run that started during an earlier destroy keeps its function alive until it ends.
  const stuck = await mapLimit(
    ours.filter(({ deleting, durable }) => deleting && durable),
    async ({ name }) => ((await cloud.unfinishedRuns(name)).length > 0 ? [name] : []),
  )
  const scheduleSteps = (schedules ?? []).map(({ name }) => deleteSchedule(cloud, name))
  const functionSteps: Step[] = [
    ...ours.filter(({ deleting }) => !deleting).map((current) => deleteFunction(cloud, current)),
    ...stuck.flat().map((name) => ({
      change: {
        action: "delete" as const,
        kind: "task" as const,
        name,
        note: "AWS waits for its unfinished runs, so this stops them",
      },
      run: () => cloud.stopRuns(name),
    })),
  ]
  const roleSteps: Step[] = role
    ? [{ change: { action: "delete", kind: "role", name: cloud.roleName }, run: () => cloud.deleteRole(role) }]
    : []
  return {
    target,
    location: cloud.location,
    changes: [...scheduleSteps, ...parts.disconnections, ...functionSteps, ...parts.leftovers, ...roleSteps].map(
      (step) => step.change,
    ),
    orphans: [],
    url: undefined,
    async apply(onDone) {
      // What starts functions goes first, so that nothing starts one that is being deleted.
      await runSteps(scheduleSteps, onDone)
      if (schedules) await cloud.deleteScheduleGroup()
      await runConnections(parts.disconnections, onDone)
      await runSteps(functionSteps, onDone)
      await runSteps(parts.leftovers, onDone)
      await runSteps(roleSteps, onDone)
    },
  }
}

/** Sorts the functions by the AWS service that calls them. */
function describeConnections(built: readonly Built[], cloud: Cloud) {
  const http: HttpFunction[] = []
  const subscriptions: DesiredSubscription[] = []
  const queues: DesiredQueueFunction[] = []
  const mappings: DesiredMapping[] = []
  const rules: DesiredRule[] = []
  for (const { definition: fn, desired } of built) {
    if (!isFunction(fn)) continue
    if (fn.kind === "http") http.push({ desired, fn })
    if (fn.kind === "queue") queues.push({ desired, fn })
    if (fn.kind === "subscriber") {
      const topicArn = cloud.arn("sns", topicName(cloud.target, (fn.topic as AnyTopic).id))
      subscriptions.push({ desired, topicArn })
    }
    if (fn.kind !== "fn" || !fn.on) continue
    const source = sourceOf(fn.on)
    if (!source) throw new PortaskError(`Function "${fn.id}" runs on events of "${fn.on.platform}", not of AWS`)
    const isManaged = "arn" in source && source.arn.split(":")[5]!.startsWith(resourcePrefix(cloud.target))
    if (isManaged) {
      const instead = source.kind === "topic" ? "topic and subscribe" : "queue"
      throw new PortaskError(`Function "${fn.id}" uses the ARN of something portask manages. Use ${instead} for that.`)
    }
    if (source.kind === "rule") rules.push({ desired, ...source })
    if (source.kind === "topic") subscriptions.push({ desired, topicArn: source.arn })
    if (source.kind === "queue") mappings.push({ desired, queueArn: source.arn, batchSize: source.batchSize })
  }
  return { http, subscriptions, queues, mappings, rules }
}

const join = (parts: readonly Part[]): Part => ({
  resources: parts.flatMap(({ resources }) => resources),
  connections: parts.flatMap(({ connections }) => connections),
  disconnections: parts.flatMap(({ disconnections }) => disconnections),
  leftovers: parts.flatMap(({ leftovers }) => leftovers),
})

/** API Gateway refuses changes to one API that overlap, so its routes go one at a time. */
async function runConnections(steps: readonly Step[], onDone?: (change: Change) => void): Promise<void> {
  const isRoute = ({ change }: Step) => change.kind === "route"
  await runSteps(steps.filter(isRoute), onDone, 1)
  await runSteps(
    steps.filter((step) => !isRoute(step)),
    onDone,
  )
}

/** A queue shares its name with the function that works through it, which is one thing to its owner. */
const describeOrphans = (steps: readonly Step[]): string[] => [
  ...new Set(steps.map(({ change: { kind, name } }) => (kind === "api" ? `the API ${name}` : name))),
]

function planRole(
  cloud: Cloud,
  target: Target,
  role: ExistingRole | undefined,
  built: readonly Built[],
  needs: Omit<RoleNeeds, "deadLetterArns">,
  onReady: (arn: string) => void,
): Step[] {
  const users = built.filter(({ desired }) => !desired.role).map(({ desired }) => desired)
  if (users.length === 0) return []
  const policies = new Set(users.flatMap((desired) => desired.policies))
  if (users.some(({ vpc }) => vpc)) policies.add(vpcPolicyArn(cloud.location))
  const wanted = [...policies].sort()
  const deadLetters = new Set(users.flatMap(({ deadLetterArn }) => deadLetterArn ?? []))
  const policy = rolePolicy(target, cloud.location, { ...needs, deadLetterArns: [...deadLetters].sort() })
  const current = role?.matches(policy) && role.attached.join() === wanted.join()
  const change: Change = { action: !role ? "create" : current ? "keep" : "update", kind: "role", name: cloud.roleName }
  return [current ? { change } : { change, run: async () => onReady(await cloud.putRole(role, policy, wanted)) }]
}

function planFunction(
  cloud: Cloud,
  current: ExistingFunction | undefined,
  desired: DesiredFunction,
  bundle: Bundle,
  roleFor: (desired: DesiredFunction) => string,
): Step {
  const change = (action: Action): Change => ({ action, kind: desired.kind, name: desired.name, note: size(bundle) })
  if (!current) {
    return { change: change("create"), run: () => cloud.createFunction(desired, bundle.zip, roleFor(desired)) }
  }
  if (current.broken) {
    return { change: change("create"), run: () => cloud.recreateFunction(desired, bundle.zip, roleFor(desired)) }
  }
  if (current.liveFingerprint === desired.fingerprint) return { change: change("keep") }
  return {
    change: change("update"),
    run: () => cloud.updateFunction(desired, bundle.zip, roleFor(desired), current.hasAlias),
  }
}

function planSchedule(
  cloud: Cloud,
  current: ExistingSchedule | undefined,
  schedule: DesiredSchedule,
  desired: DesiredFunction,
  roleFor: (desired: DesiredFunction) => string,
): Step {
  const targetArn = cloud.aliasArn(desired.name)
  const note = `${schedule.expression} ${schedule.timezone}`
  const change = (action: Action): Change => ({ action, kind: "schedule", name: schedule.name, note })
  const same =
    current?.expression === schedule.expression &&
    current.timezone === schedule.timezone &&
    current.targetArn === targetArn &&
    current.deadLetterArn === desired.deadLetterArn &&
    current.roleArn === roleFor(desired)
  if (same) return { change: change("keep") }
  return {
    change: change(current ? "update" : "create"),
    run: () =>
      cloud.putSchedule(
        schedule,
        { targetArn, roleArn: roleFor(desired), deadLetterArn: desired.deadLetterArn },
        current !== undefined,
      ),
  }
}

const deleteSchedule = (cloud: Cloud, name: string): Step => ({
  change: { action: "delete", kind: "schedule", name },
  run: () => cloud.deleteSchedule(name),
})

const deleteFunction = (cloud: Cloud, current: ExistingFunction): Step => ({
  change: {
    action: "delete",
    kind: current.durable ? "task" : "function",
    name: current.name,
    ...(current.durable && { note: "stops its unfinished runs" }),
  },
  run: () => cloud.deleteFunction(current),
})

function assertUsable(
  current: ExistingFunction | undefined,
  { name, id, kind, durable }: DesiredFunction,
  target: Target,
): void {
  if (!current) return
  if (!isOurs(current.tags, target)) {
    throw new PortaskError(
      `A Lambda function named ${name} exists but was not made by portask. Rename ${kind} "${id}" or the app, or remove that function.`,
    )
  }
  if (current.deleting) {
    throw new PortaskError(`AWS is still deleting the Lambda function ${name}. Try again in a few minutes.`)
  }
  if (current.durable !== (durable !== undefined)) {
    throw new PortaskError(
      `The Lambda function ${name} is ${current.durable ? "" : "not "}durable, and AWS only allows durability to be set when a function is created. ` +
        `To use this name for a ${kind}, delete that function yourself first, or rename ${kind} "${id}".`,
    )
  }
}

const size = ({ zip }: Bundle): string => `${(zip.byteLength / 1_000_000).toFixed(1)} MB`
