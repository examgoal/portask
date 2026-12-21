import { type AnyTask, PortaskError } from "portask"
import { assertTarget, type Target } from "../naming.ts"
import type { AwsOptions } from "../options.ts"
import { type Bundle, bundleTask, type TaskSource } from "./bundle.ts"
import {
  type Clients,
  Cloud,
  type ExistingFunction,
  type ExistingRole,
  type ExistingSchedule,
  mapLimit,
} from "./cloud.ts"
import {
  type DesiredFunction,
  type DesiredSchedule,
  describeFunction,
  describeSchedule,
  type Location,
  rolePolicy,
  tagsFor,
  vpcPolicyArn,
} from "./desired.ts"

export type { TaskSource } from "./bundle.ts"
export { type Clients, createClients } from "./cloud.ts"
export type { Location } from "./desired.ts"

export interface DeployOptions {
  target: Target
  /** The project's root folder. */
  root: string
  tasks: readonly (TaskSource & { task: AnyTask })[]
  /** Environment variables for every task. */
  environment?: Record<string, string>
  /** Settings for every task, overridden by each task's own. */
  defaults?: AwsOptions
  /** Also delete deployed tasks that are no longer in the project. */
  prune?: boolean
  clients: Clients
}

export type Action = "create" | "update" | "delete" | "keep"

export interface Change {
  action: Action
  kind: "role" | "task" | "schedule"
  name: string
  note?: string
}

export interface Plan {
  target: Target
  location: Location
  /** Every resource, including those that stay as they are. */
  changes: Change[]
  /** Deployed tasks that are no longer in the project and stay because `prune` is off. */
  orphans: string[]
  /** Carries the plan out. Calls `onDone` after each change. */
  apply(onDone?: (change: Change) => void): Promise<void>
}

interface Step {
  change: Change
  run?: () => Promise<void>
}

/** Compares the project with what is deployed. Reads from AWS but changes nothing. */
export async function planDeploy(options: DeployOptions, pause?: (ms: number) => Promise<void>): Promise<Plan> {
  const { target, root, tasks, environment = {}, defaults, prune = false, clients } = options
  assertTarget(target)

  const built = await mapLimit(tasks, async ({ task, ...source }) => {
    const bundle = await bundleTask(source, target, root)
    const desired = describeFunction(task, bundle, target, defaults, environment)
    return { desired, bundle, schedule: describeSchedule(task) }
  })

  const cloud = await Cloud.connect(clients, target, pause)
  // With a role of your own for every task, a deploy needs no access to IAM.
  const usesSharedRole = built.some(({ desired }) => !desired.role)
  const [functions, role, schedules] = await Promise.all([
    cloud.listFunctions(),
    usesSharedRole ? cloud.getRole() : undefined,
    cloud.listSchedules(),
  ])
  const existing = new Map(functions.map((item) => [item.name, item]))
  for (const { desired } of built) assertUsable(existing.get(desired.name), desired, target)

  const removed = functions.filter(
    ({ name, tags, deleting }) =>
      !deleting && !built.some(({ desired }) => desired.name === name) && isOurs(tags, target),
  )
  const removedSchedules = (schedules ?? []).filter(
    ({ name }) => !built.some(({ schedule }) => schedule?.name === name),
  )

  // Resolved by the role's step, which runs before anything that needs it.
  let roleArn = role?.arn
  const roleFor = (desired: DesiredFunction) => desired.role ?? roleArn!

  const roleStep = planRole(cloud, target, role, built, (arn) => (roleArn = arn))
  const taskSteps = built.map(({ desired, bundle }) =>
    planTask(cloud, existing.get(desired.name), desired, bundle, roleFor),
  )
  const scheduleSteps = built.flatMap(({ desired, schedule }) => {
    if (!schedule) return []
    const current = schedules?.find(({ name }) => name === schedule.name)
    return [planSchedule(cloud, current, schedule, desired, roleFor)]
  })
  const removals: Step[] = [
    // A schedule that outlives its task's definition would keep starting it, so it always goes.
    ...removedSchedules.map(({ name }) => ({
      change: { action: "delete" as const, kind: "schedule" as const, name },
      run: () => cloud.deleteSchedule(name),
    })),
    ...(prune ? removed : []).map(({ name }) => ({
      change: { action: "delete" as const, kind: "task" as const, name, note: "stops its unfinished runs" },
      run: () => cloud.deleteFunction(name),
    })),
  ]

  return {
    target,
    location: cloud.location,
    changes: [...roleStep, ...taskSteps, ...scheduleSteps, ...removals].map(({ change }) => change),
    orphans: prune ? [] : removed.map(({ name }) => name),
    async apply(onDone) {
      const needsGroup = !schedules && scheduleSteps.length > 0
      await runSteps(roleStep, onDone)
      await runSteps(taskSteps, onDone)
      if (needsGroup) await cloud.createScheduleGroup()
      await runSteps(scheduleSteps, onDone)
      await runSteps(removals, onDone)
    },
  }
}

/**
 * Runs a few steps at a time. After a failure nothing new starts, and the error names every step that
 * failed. What is done stays done, so running the deploy again continues from there.
 */
async function runSteps(steps: readonly Step[], onDone?: (change: Change) => void): Promise<void> {
  const failures: { change: Change; error: Error }[] = []
  await mapLimit(steps, async ({ change, run }) => {
    if (!run || failures.length > 0) return
    try {
      await run()
    } catch (error) {
      failures.push({ change, error: error as Error })
      return
    }
    onDone?.(change)
  })
  if (failures.length === 0) return
  const lines = failures.map(({ change: { action, kind, name }, error }) => {
    const reason = error instanceof PortaskError ? error.message : `AWS: ${error.name}: ${error.message}`
    return `Could not ${action} ${kind} ${name}. ${reason}`
  })
  throw new PortaskError(lines.join("\n"), { cause: failures[0]!.error })
}

function planRole(
  cloud: Cloud,
  target: Target,
  role: ExistingRole | undefined,
  built: { desired: DesiredFunction; schedule: DesiredSchedule | undefined }[],
  onReady: (arn: string) => void,
): Step[] {
  const users = built.filter(({ desired }) => !desired.role).map(({ desired }) => desired)
  if (users.length === 0) return []
  const policies = new Set(users.flatMap((desired) => desired.policies))
  if (users.some(({ vpc }) => vpc)) policies.add(vpcPolicyArn(cloud.location))
  const wanted = [...policies].sort()
  const deadLetters = new Set(users.flatMap(({ deadLetterArn }) => deadLetterArn ?? []))
  const policy = rolePolicy(target, cloud.location, [...deadLetters].sort())
  const current = role?.matches(policy) && role.attached.join() === wanted.join()
  const change: Change = { action: !role ? "create" : current ? "keep" : "update", kind: "role", name: cloud.roleName }
  return [current ? { change } : { change, run: async () => onReady(await cloud.putRole(role, policy, wanted)) }]
}

function planTask(
  cloud: Cloud,
  current: ExistingFunction | undefined,
  desired: DesiredFunction,
  bundle: Bundle,
  roleFor: (desired: DesiredFunction) => string,
): Step {
  const change = (action: Action): Change => ({ action, kind: "task", name: desired.name, note: size(bundle) })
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

function assertUsable(current: ExistingFunction | undefined, { name, taskId }: DesiredFunction, target: Target): void {
  if (!current) return
  if (!isOurs(current.tags, target)) {
    throw new PortaskError(
      `A Lambda function named ${name} exists but was not made by portask. Rename task "${taskId}" or the app, or remove that function.`,
    )
  }
  if (current.deleting) {
    throw new PortaskError(`AWS is still deleting the Lambda function ${name}. Try again in a few minutes.`)
  }
  if (!current.durable) {
    throw new PortaskError(
      `The Lambda function ${name} is not durable, and AWS only allows durability to be set when a function is created. Delete it yourself if you no longer need it, or rename task "${taskId}".`,
    )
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
  const [functions, role, schedules] = await Promise.all([
    cloud.listFunctions(),
    cloud.getRole(),
    cloud.listSchedules(),
  ])
  const change = (kind: Change["kind"], name: string, note?: string): Change => ({
    action: "delete",
    kind,
    name,
    ...(note && { note }),
  })
  const ours = functions.filter(({ tags }) => isOurs(tags, target))
  // A run that started during an earlier destroy keeps its function alive until it ends.
  const stuck = await mapLimit(
    ours.filter(({ deleting }) => deleting),
    async ({ name }) => ((await cloud.unfinishedRuns(name)).length > 0 ? [name] : []),
  )
  const scheduleSteps: Step[] = (schedules ?? []).map(({ name }) => ({
    change: change("schedule", name),
    run: () => cloud.deleteSchedule(name),
  }))
  const taskSteps: Step[] = [
    ...ours
      .filter(({ deleting }) => !deleting)
      .map(({ name }) => ({
        change: change("task", name, "stops its unfinished runs"),
        run: () => cloud.deleteFunction(name),
      })),
    ...stuck.flat().map((name) => ({
      change: change("task", name, "AWS waits for its unfinished runs, so this stops them"),
      run: () => cloud.stopRuns(name),
    })),
  ]
  const roleSteps: Step[] = role ? [{ change: change("role", cloud.roleName), run: () => cloud.deleteRole(role) }] : []
  return {
    target,
    location: cloud.location,
    changes: [...scheduleSteps, ...taskSteps, ...roleSteps].map((step) => step.change),
    orphans: [],
    async apply(onDone) {
      // Schedules go first, so that nothing starts a task that is being deleted.
      await runSteps(scheduleSteps, onDone)
      if (schedules) await cloud.deleteScheduleGroup()
      await runSteps(taskSteps, onDone)
      await runSteps(roleSteps, onDone)
    },
  }
}

const isOurs = (tags: Record<string, string>, target: Target): boolean =>
  Object.entries(tagsFor(target)).every(([key, value]) => tags[key] === value)

const size = ({ zip }: Bundle): string => `${(zip.byteLength / 1_000_000).toFixed(1)} MB`
