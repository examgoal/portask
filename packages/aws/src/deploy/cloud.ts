import {
  AttachRolePolicyCommand,
  CreateRoleCommand,
  DeleteRoleCommand,
  DeleteRolePolicyCommand,
  DetachRolePolicyCommand,
  GetRoleCommand,
  GetRolePolicyCommand,
  IAMClient,
  ListAttachedRolePoliciesCommand,
  PutRolePolicyCommand,
  UpdateAssumeRolePolicyCommand,
} from "@aws-sdk/client-iam"
import {
  CreateAliasCommand,
  CreateFunctionCommand,
  DeleteFunctionCommand,
  type FunctionConfiguration,
  GetFunctionConfigurationCommand,
  LambdaClient,
  ListDurableExecutionsByFunctionCommand,
  ListFunctionsCommand,
  ListTagsCommand,
  PublishVersionCommand,
  StopDurableExecutionCommand,
  UpdateAliasCommand,
  UpdateFunctionCodeCommand,
  UpdateFunctionConfigurationCommand,
} from "@aws-sdk/client-lambda"
import {
  CreateScheduleCommand,
  CreateScheduleGroupCommand,
  DeleteScheduleCommand,
  DeleteScheduleGroupCommand,
  GetScheduleCommand,
  ListSchedulesCommand,
  SchedulerClient,
  UpdateScheduleCommand,
} from "@aws-sdk/client-scheduler"
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts"
import { PortaskError } from "portask"
import { ALIAS, resourcePrefix, type Target } from "../naming.ts"
import {
  aliasArn,
  type DesiredFunction,
  type DesiredSchedule,
  functionArn,
  type Location,
  RUNTIME,
  roleName,
  rolePolicy,
  scheduleGroup,
  tagsFor,
  trustPolicy,
} from "./desired.ts"

export interface Clients {
  lambda: Pick<LambdaClient, "send">
  iam: Pick<IAMClient, "send">
  scheduler: Pick<SchedulerClient, "send">
  sts: Pick<STSClient, "send">
  region: string
}

export async function createClients(region?: string): Promise<Clients> {
  const config = region ? { region } : {}
  const lambda = new LambdaClient(config)
  return {
    lambda,
    iam: new IAMClient(config),
    scheduler: new SchedulerClient(config),
    sts: new STSClient(config),
    region: await lambda.config.region(),
  }
}

export interface ExistingFunction {
  name: string
  durable: boolean
  tags: Record<string, string>
  /** What the live alias runs. Missing if a deploy stopped before the alias was made. */
  liveFingerprint?: string
  hasAlias: boolean
  /** Lambda deletes durable functions in the background and keeps listing them until it is done. */
  deleting: boolean
}

export interface ExistingSchedule {
  name: string
  expression: string
  timezone: string
  roleArn: string
  targetArn: string
}

export interface ExistingRole {
  arn: string
  upToDate: boolean
  attached: string[]
}

const POLICY_NAME = "portask"
const RETRY_DELAY_MS = 2_000
const MAX_WAIT_MS = 120_000

/** Everything the deployer asks of AWS. Holds no decisions, only calls. */
export class Cloud {
  readonly #clients: Clients
  readonly #target: Target
  readonly location: Location
  readonly #pause: (ms: number) => Promise<void>

  private constructor(clients: Clients, target: Target, location: Location, pause: (ms: number) => Promise<void>) {
    this.#clients = clients
    this.#target = target
    this.location = location
    this.#pause = pause
  }

  static async connect(
    clients: Clients,
    target: Target,
    pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  ): Promise<Cloud> {
    const { Account: account, Arn: arn } = await clients.sts.send(new GetCallerIdentityCommand({}))
    const partition = arn!.split(":")[1]!
    return new Cloud(clients, target, { account: account!, region: clients.region, partition }, pause)
  }

  async listFunctions(): Promise<ExistingFunction[]> {
    const { lambda } = this.#clients
    const found: FunctionConfiguration[] = []
    let marker: string | undefined
    do {
      const page = await lambda.send(new ListFunctionsCommand({ ...(marker && { Marker: marker }) }))
      found.push(...(page.Functions ?? []))
      marker = page.NextMarker
    } while (marker)
    const ours = found.filter(({ FunctionName }) => FunctionName?.startsWith(resourcePrefix(this.#target)))
    const existing = await mapLimit(ours, async (item) => {
      const name = item.FunctionName!
      const [tagged, current, live] = await Promise.all([
        orMissing(lambda.send(new ListTagsCommand({ Resource: item.FunctionArn! }))),
        orMissing(lambda.send(new GetFunctionConfigurationCommand({ FunctionName: name }))),
        orMissing(lambda.send(new GetFunctionConfigurationCommand({ FunctionName: name, Qualifier: ALIAS }))),
      ])
      // Deleted since it was listed.
      if (!tagged || !current) return []
      const { Tags: tags = {} } = tagged
      const liveFingerprint = live && readFingerprint(live.Description)
      const found: ExistingFunction = {
        name,
        durable: item.DurableConfig !== undefined,
        tags,
        hasAlias: live !== undefined,
        deleting: current.State === "Deleting",
        ...(liveFingerprint && { liveFingerprint }),
      }
      return [found]
    })
    return existing.flat()
  }

  async createFunction(desired: DesiredFunction, zip: Uint8Array, roleArn: string): Promise<void> {
    const { lambda } = this.#clients
    await this.#untilRoleWorks(() =>
      lambda.send(
        new CreateFunctionCommand({
          ...configuration(desired, roleArn),
          Architectures: [desired.architecture],
          Code: { ZipFile: zip },
          Tags: tagsFor(this.#target),
        }),
      ),
    )
    await this.#publish(desired, false)
  }

  async updateFunction(desired: DesiredFunction, zip: Uint8Array, roleArn: string, hasAlias: boolean): Promise<void> {
    const { lambda } = this.#clients
    await this.#settled(desired.name)
    await lambda.send(
      new UpdateFunctionCodeCommand({
        FunctionName: desired.name,
        ZipFile: zip,
        Architectures: [desired.architecture],
      }),
    )
    await this.#settled(desired.name)
    await this.#untilRoleWorks(() =>
      lambda.send(new UpdateFunctionConfigurationCommand(configuration(desired, roleArn))),
    )
    await this.#publish(desired, hasAlias)
  }

  /** Freezes the uploaded code as a version, then moves the alias, which is the moment it goes live. */
  async #publish({ name }: DesiredFunction, hasAlias: boolean): Promise<void> {
    const { lambda } = this.#clients
    await this.#settled(name)
    const { Version: version } = await lambda.send(new PublishVersionCommand({ FunctionName: name }))
    await this.#settled(name, version!)
    const alias = { FunctionName: name, Name: ALIAS, FunctionVersion: version! }
    await lambda.send(hasAlias ? new UpdateAliasCommand(alias) : (new CreateAliasCommand(alias) as never))
  }

  /** Lambda applies changes in the background and rejects new ones until it is done. */
  async #settled(name: string, qualifier?: string): Promise<void> {
    for (let waited = 0; waited < MAX_WAIT_MS; waited += RETRY_DELAY_MS) {
      const state = await this.#clients.lambda.send(
        new GetFunctionConfigurationCommand({ FunctionName: name, ...(qualifier && { Qualifier: qualifier }) }),
      )
      if (state.State === "Failed" || state.LastUpdateStatus === "Failed") {
        throw new PortaskError(`Lambda could not set up ${name}: ${state.LastUpdateStatusReason ?? state.StateReason}`)
      }
      if (state.State !== "Pending" && state.LastUpdateStatus !== "InProgress") return
      await this.#pause(RETRY_DELAY_MS)
    }
    throw new PortaskError(`Lambda did not finish setting up ${name} in two minutes`)
  }

  /** A new role takes a few seconds to be usable. AWS only says that it can't be assumed. */
  async #untilRoleWorks<T>(run: () => Promise<T>): Promise<T> {
    for (let waited = 0; ; waited += RETRY_DELAY_MS) {
      try {
        return await run()
      } catch (error) {
        const notYet = /assume/i.test((error as Error).message) && waited < 30_000
        if (!notYet) throw error
        await this.#pause(RETRY_DELAY_MS)
      }
    }
  }

  /** Stops unfinished runs first, because Lambda would keep the function until they end by themselves. */
  async deleteFunction(name: string): Promise<void> {
    await this.#stopRuns(name)
    await orMissing(this.#clients.lambda.send(new DeleteFunctionCommand({ FunctionName: name })))
  }

  async #stopRuns(name: string): Promise<void> {
    const { lambda } = this.#clients
    const arns: string[] = []
    let marker: string | undefined
    do {
      const page = await orMissing(
        lambda.send(
          new ListDurableExecutionsByFunctionCommand({
            FunctionName: name,
            Statuses: ["RUNNING"],
            ...(marker && { Marker: marker }),
          }),
        ),
      )
      arns.push(...(page?.DurableExecutions ?? []).map(({ DurableExecutionArn }) => DurableExecutionArn!))
      marker = page?.NextMarker
    } while (marker)
    const reason = { ErrorType: "PortaskError", ErrorMessage: "The task was deleted" }
    await mapLimit(arns, (DurableExecutionArn) =>
      orMissing(lambda.send(new StopDurableExecutionCommand({ DurableExecutionArn, Error: reason }))),
    )
  }

  async getRole(): Promise<ExistingRole | undefined> {
    const { iam } = this.#clients
    const RoleName = this.roleName
    const role = await orMissing(iam.send(new GetRoleCommand({ RoleName })))
    if (!role) return undefined
    const tags = Object.fromEntries((role.Role?.Tags ?? []).map(({ Key, Value }) => [Key, Value]))
    if (Object.entries(tagsFor(this.#target)).some(([key, value]) => tags[key] !== value)) {
      throw new PortaskError(
        `An IAM role named ${RoleName} exists but was not made by portask. Rename the app or stage.`,
      )
    }
    const [policy, attached] = await Promise.all([
      orMissing(iam.send(new GetRolePolicyCommand({ RoleName, PolicyName: POLICY_NAME }))),
      iam.send(new ListAttachedRolePoliciesCommand({ RoleName })),
    ])
    return {
      arn: role.Role!.Arn!,
      upToDate:
        sameJson(policy?.PolicyDocument, rolePolicy(this.#target, this.location)) &&
        sameJson(role.Role!.AssumeRolePolicyDocument, trustPolicy),
      attached: (attached.AttachedPolicies ?? []).map(({ PolicyArn }) => PolicyArn!).sort(),
    }
  }

  async putRole(existing: ExistingRole | undefined, policies: string[]): Promise<string> {
    const { iam } = this.#clients
    const RoleName = this.roleName
    let arn = existing?.arn
    if (!arn) {
      const { Role: role } = await iam.send(
        new CreateRoleCommand({
          RoleName,
          AssumeRolePolicyDocument: trustPolicy,
          Description: `Runs the portask tasks of ${this.#target.app}/${this.#target.stage}`,
          Tags: Object.entries(tagsFor(this.#target)).map(([Key, Value]) => ({ Key, Value })),
        }),
      )
      arn = role!.Arn!
    } else {
      await iam.send(new UpdateAssumeRolePolicyCommand({ RoleName, PolicyDocument: trustPolicy }))
    }
    await iam.send(
      new PutRolePolicyCommand({
        RoleName,
        PolicyName: POLICY_NAME,
        PolicyDocument: rolePolicy(this.#target, this.location),
      }),
    )
    const attached = existing?.attached ?? []
    for (const PolicyArn of policies.filter((policy) => !attached.includes(policy))) {
      await iam.send(new AttachRolePolicyCommand({ RoleName, PolicyArn }))
    }
    for (const PolicyArn of attached.filter((policy) => !policies.includes(policy))) {
      await iam.send(new DetachRolePolicyCommand({ RoleName, PolicyArn }))
    }
    return arn
  }

  async deleteRole({ attached }: ExistingRole): Promise<void> {
    const { iam } = this.#clients
    const RoleName = this.roleName
    for (const PolicyArn of attached) await iam.send(new DetachRolePolicyCommand({ RoleName, PolicyArn }))
    await orMissing(iam.send(new DeleteRolePolicyCommand({ RoleName, PolicyName: POLICY_NAME })))
    await iam.send(new DeleteRoleCommand({ RoleName }))
  }

  /** `undefined` when the schedule group does not exist yet. */
  async listSchedules(): Promise<ExistingSchedule[] | undefined> {
    const { scheduler } = this.#clients
    const GroupName = scheduleGroup(this.#target)
    const names: string[] = []
    let token: string | undefined
    do {
      const page = await orMissing(
        scheduler.send(new ListSchedulesCommand({ GroupName, ...(token && { NextToken: token }) })),
      )
      if (!page) return undefined
      names.push(...(page.Schedules ?? []).map(({ Name }) => Name!))
      token = page.NextToken
    } while (token)
    const found = await mapLimit(names, async (Name) => {
      const schedule = await scheduler.send(new GetScheduleCommand({ GroupName, Name }))
      return {
        name: Name,
        expression: schedule.ScheduleExpression ?? "",
        timezone: schedule.ScheduleExpressionTimezone ?? "UTC",
        roleArn: schedule.Target?.RoleArn ?? "",
        targetArn: schedule.Target?.Arn ?? "",
      }
    })
    // Leave alone anything else that lives in a group with this name.
    const ours = functionArn(this.location, resourcePrefix(this.#target))
    return found.filter(({ targetArn }) => targetArn.startsWith(ours))
  }

  async createScheduleGroup(): Promise<void> {
    await this.#clients.scheduler.send(
      new CreateScheduleGroupCommand({
        Name: scheduleGroup(this.#target),
        Tags: Object.entries(tagsFor(this.#target)).map(([Key, Value]) => ({ Key, Value })),
      }),
    )
  }

  async putSchedule(desired: DesiredSchedule, targetArn: string, roleArn: string, exists: boolean): Promise<void> {
    const schedule = {
      GroupName: scheduleGroup(this.#target),
      Name: desired.name,
      ScheduleExpression: desired.expression,
      ScheduleExpressionTimezone: desired.timezone,
      FlexibleTimeWindow: { Mode: "OFF" as const },
      Target: {
        Arn: targetArn,
        RoleArn: roleArn,
        // Scheduler fills in the time. The task works out its input from it.
        Input: JSON.stringify({ portask: 1, scheduledAt: "<aws.scheduler.scheduled-time>" }),
      },
    }
    await this.#untilRoleWorks(() =>
      this.#clients.scheduler.send(
        exists ? new UpdateScheduleCommand(schedule) : (new CreateScheduleCommand(schedule) as never),
      ),
    )
  }

  async deleteSchedule(name: string): Promise<void> {
    await orMissing(
      this.#clients.scheduler.send(new DeleteScheduleCommand({ GroupName: scheduleGroup(this.#target), Name: name })),
    )
  }

  /** Deletes the group unless it still holds schedules, because deleting it would delete those too. */
  async deleteScheduleGroup(): Promise<void> {
    const { scheduler } = this.#clients
    const GroupName = scheduleGroup(this.#target)
    const left = await orMissing(scheduler.send(new ListSchedulesCommand({ GroupName })))
    if (left?.Schedules?.length === 0)
      await orMissing(scheduler.send(new DeleteScheduleGroupCommand({ Name: GroupName })))
  }

  get roleName(): string {
    return roleName(this.#target, this.location)
  }

  aliasArn(name: string): string {
    return aliasArn(this.location, name)
  }
}

function configuration(desired: DesiredFunction, roleArn: string) {
  return {
    FunctionName: desired.name,
    Description: `portask task ${desired.taskId} [${desired.fingerprint}]`,
    Runtime: RUNTIME,
    Handler: "index.handler",
    Role: roleArn,
    MemorySize: desired.memory,
    Timeout: desired.timeout,
    Environment: { Variables: desired.environment },
    DurableConfig: { ExecutionTimeout: desired.executionTimeout, RetentionPeriodInDays: desired.retentionDays },
    // Empty lists take a function back out of a VPC.
    VpcConfig: { SubnetIds: desired.vpc?.subnetIds ?? [], SecurityGroupIds: desired.vpc?.securityGroupIds ?? [] },
  } as const
}

const readFingerprint = (description: string | undefined): string | undefined =>
  /\[([0-9a-f]{32})\]$/.exec(description ?? "")?.[1]

/** IAM returns policy documents URL-encoded, and may reorder them. */
/** Compares policies. IAM returns their lists in a different order from one read to the next. */
function sameJson(actual: string | undefined, expected: string): boolean {
  if (!actual) return false
  const unordered = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map((item) => JSON.stringify(unordered(item))).sort()
    if (typeof value !== "object" || value === null) return value
    return Object.entries(value)
      .map(([key, item]) => JSON.stringify([key, unordered(item)]))
      .sort()
  }
  try {
    const [a, b] = [decodeURIComponent(actual), expected].map((text) => JSON.stringify(unordered(JSON.parse(text))))
    return a === b
  } catch {
    return false
  }
}

async function orMissing<T>(request: Promise<T>): Promise<T | undefined> {
  try {
    return await request
  } catch (error) {
    if (["ResourceNotFoundException", "NoSuchEntityException", "NoSuchEntity"].includes((error as Error).name)) {
      return undefined
    }
    throw error
  }
}

/** Lambda and IAM throttle bursts of management calls, so only a few run at once. */
export async function mapLimit<T, R>(items: readonly T[], run: (item: T) => Promise<R>, limit = 4): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await run(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}
