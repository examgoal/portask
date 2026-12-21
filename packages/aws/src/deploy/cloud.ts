import { ApiGatewayV2Client } from "@aws-sdk/client-apigatewayv2"
import { CloudWatchLogsClient, CreateLogGroupCommand, PutRetentionPolicyCommand } from "@aws-sdk/client-cloudwatch-logs"
import { EventBridgeClient } from "@aws-sdk/client-eventbridge"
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
  AddPermissionCommand,
  CreateAliasCommand,
  CreateEventSourceMappingCommand,
  CreateFunctionCommand,
  DeleteEventSourceMappingCommand,
  DeleteFunctionCommand,
  type FunctionConfiguration,
  GetFunctionConfigurationCommand,
  GetPolicyCommand,
  LambdaClient,
  ListDurableExecutionsByFunctionCommand,
  ListEventSourceMappingsCommand,
  ListFunctionsCommand,
  ListTagsCommand,
  ListVersionsByFunctionCommand,
  PublishVersionCommand,
  RemovePermissionCommand,
  StopDurableExecutionCommand,
  UpdateAliasCommand,
  UpdateEventSourceMappingCommand,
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
import { SNSClient } from "@aws-sdk/client-sns"
import { SQSClient } from "@aws-sdk/client-sqs"
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts"
import { PortaskError } from "portask"
import { ALIAS, hash, type Location, resourcePrefix, type Target } from "../naming.ts"
import {
  aliasArn,
  type DesiredFunction,
  type DesiredSchedule,
  functionArn,
  isOurs,
  RUNTIME,
  resourceGroup,
  roleName,
  tagsFor,
  trustPolicy,
} from "./desired.ts"
import { allPages, mapLimit, orMissing, sameJson } from "./steps.ts"

export interface Clients {
  lambda: Pick<LambdaClient, "send">
  logs: Pick<CloudWatchLogsClient, "send">
  iam: Pick<IAMClient, "send">
  scheduler: Pick<SchedulerClient, "send">
  api: Pick<ApiGatewayV2Client, "send">
  sns: Pick<SNSClient, "send">
  sqs: Pick<SQSClient, "send">
  events: Pick<EventBridgeClient, "send">
  sts: Pick<STSClient, "send">
  region: string
}

export async function createClients(region?: string): Promise<Clients> {
  const base = region ? { region } : {}
  // A deploy makes many calls at once, and AWS allows only a few of some of them per second.
  const config = { ...base, maxAttempts: 10, retryMode: "adaptive" }
  const lambda = new LambdaClient(config)
  return {
    lambda,
    logs: new CloudWatchLogsClient(config),
    iam: new IAMClient(config),
    scheduler: new SchedulerClient(config),
    api: new ApiGatewayV2Client(config),
    sns: new SNSClient(config),
    sqs: new SQSClient(config),
    events: new EventBridgeClient(config),
    // The first call. Without a connection it should fail soon.
    sts: new STSClient(base),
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
  /** Lambda could not create it, for example because of a wrong subnet. It can't be repaired. */
  broken: boolean
  /** What may call its live alias, by `permissionId`. Not read for tasks, which nothing but a role calls. */
  permissions: ReadonlySet<string>
}

export interface ExistingSchedule {
  name: string
  expression: string
  timezone: string
  roleArn: string
  targetArn: string
  deadLetterArn: string | undefined
}

/** What makes Lambda read from a queue. */
export interface ExistingMapping {
  id: string
  functionArn: string
  queueArn: string
  batchSize: number
  concurrency: number | undefined
  /** Made by a deploy, and not by hand. */
  ours: boolean
}

export interface ExistingRole {
  arn: string
  /** Whether its trust and permissions are those given. */
  matches(policy: string): boolean
  attached: string[]
}

const POLICY_NAME = "portask"
const RETRY_DELAY_MS = 2_000
const MAX_WAIT_MS = 120_000
/** A run shows up in Lambda's lookups about a second after it was accepted. */
const LOOKUP_DELAY_MS = 2_000
/** Lambda may hold an accepted run back for hours, on the version that was live at the time. */
const OLD_VERSION_MS = 24 * 3_600_000
const UNFINISHED = ["RUNNING", "PAUSING", "PAUSED"] as const

/** Everything the deployer asks of AWS. Holds no decisions, only calls. */
export class Cloud {
  readonly clients: Clients
  readonly target: Target
  readonly location: Location
  readonly pause: (ms: number) => Promise<void>

  private constructor(clients: Clients, target: Target, location: Location, pause: (ms: number) => Promise<void>) {
    this.clients = clients
    this.target = target
    this.location = location
    this.pause = pause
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
    const { lambda } = this.clients
    const found = await allPages<FunctionConfiguration>(async (Marker) => {
      const page = await lambda.send(new ListFunctionsCommand({ ...(Marker && { Marker }) }))
      return { items: page.Functions, next: page.NextMarker }
    })
    const ours = found.filter(({ FunctionName }) => FunctionName?.startsWith(resourcePrefix(this.target)))
    const existing = await mapLimit(ours, async (item) => {
      const name = item.FunctionName!
      const durable = item.DurableConfig !== undefined
      const [tagged, current, live, policy] = await Promise.all([
        orMissing(lambda.send(new ListTagsCommand({ Resource: item.FunctionArn! }))),
        orMissing(lambda.send(new GetFunctionConfigurationCommand({ FunctionName: name }))),
        orMissing(lambda.send(new GetFunctionConfigurationCommand({ FunctionName: name, Qualifier: ALIAS }))),
        durable ? undefined : orMissing(lambda.send(new GetPolicyCommand({ FunctionName: name, Qualifier: ALIAS }))),
      ])
      // Deleted since it was listed.
      if (!tagged || !current) return []
      const { Tags: tags = {} } = tagged
      const liveFingerprint = live && readFingerprint(live.Description)
      const found: ExistingFunction = {
        name,
        durable,
        tags,
        hasAlias: live !== undefined,
        deleting: current.State === "Deleting",
        broken: current.State === "Failed" && !live,
        permissions: readPermissions(policy?.Policy),
        ...(liveFingerprint && { liveFingerprint }),
      }
      return [found]
    })
    return existing.flat()
  }

  async createFunction(desired: DesiredFunction, zip: Uint8Array, roleArn: string): Promise<void> {
    const { lambda } = this.clients
    await this.#keepLogs(desired)
    const { CodeSha256: code } = await this.retryWhile(isRoleNew, () =>
      lambda.send(
        new CreateFunctionCommand({
          ...configuration(desired, roleArn),
          Architectures: [desired.architecture],
          Code: { ZipFile: zip },
          Tags: tagsFor(this.target),
        }),
      ),
    )
    await this.#publish(desired, code, false)
  }

  /** Replaces a function that Lambda could not create. Nothing has ever run on it. */
  async recreateFunction(desired: DesiredFunction, zip: Uint8Array, roleArn: string): Promise<void> {
    const { lambda } = this.clients
    await orMissing(lambda.send(new DeleteFunctionCommand({ FunctionName: desired.name })))
    for (let waited = 0; waited < MAX_WAIT_MS; waited += RETRY_DELAY_MS) {
      const left = await orMissing(lambda.send(new GetFunctionConfigurationCommand({ FunctionName: desired.name })))
      if (!left) return this.createFunction(desired, zip, roleArn)
      await this.pause(RETRY_DELAY_MS)
    }
    throw new PortaskError("AWS is still deleting what an earlier deploy left behind. Try again in a few minutes.")
  }

  async updateFunction(desired: DesiredFunction, zip: Uint8Array, roleArn: string, hasAlias: boolean): Promise<void> {
    const { lambda } = this.clients
    await this.#keepLogs(desired)
    // Whether an earlier update failed doesn't matter, because this one replaces it.
    await this.#settled(desired.name, { allowFailed: true })
    const { CodeSha256: code } = await lambda.send(
      new UpdateFunctionCodeCommand({
        FunctionName: desired.name,
        ZipFile: zip,
        Architectures: [desired.architecture],
      }),
    )
    await this.#settled(desired.name)
    await this.retryWhile(isRoleNew, () =>
      lambda.send(
        new UpdateFunctionConfigurationCommand({
          // An empty ARN removes the one from before. Only an update may have it.
          DeadLetterConfig: { TargetArn: "" },
          ...configuration(desired, roleArn),
        }),
      ),
    )
    await this.#publish(desired, code, hasAlias)
    await this.#deleteOldVersions(desired)
  }

  /** Freezes the uploaded code as a version, then moves the alias, which is the moment it goes live. */
  async #publish(desired: DesiredFunction, code: string | undefined, hasAlias: boolean): Promise<void> {
    const { lambda } = this.clients
    const { name } = desired
    await this.#settled(name)
    const published = await lambda.send(new PublishVersionCommand({ FunctionName: name }))
    // Code and settings are uploaded one after the other, so another deploy can get in between.
    if (published.CodeSha256 !== code || published.Description !== description(desired)) {
      throw new PortaskError("Another deploy changed it at the same time. Run this deploy again.")
    }
    const { Version: version } = published
    await this.#settled(name, { qualifier: version! })
    const alias = { FunctionName: name, Name: ALIAS, FunctionVersion: version! }
    await lambda.send(hasAlias ? new UpdateAliasCommand(alias) : (new CreateAliasCommand(alias) as never))
  }

  /** Creates the log group before Lambda does, because Lambda's would keep everything forever. */
  async #keepLogs({ name, logRetentionDays }: DesiredFunction): Promise<void> {
    if (logRetentionDays === false) return
    const { logs } = this.clients
    const logGroupName = `/aws/lambda/${name}`
    await logs.send(new CreateLogGroupCommand({ logGroupName })).catch((error) => {
      if (error.name !== "ResourceAlreadyExistsException") throw error
    })
    await logs.send(new PutRetentionPolicyCommand({ logGroupName, retentionInDays: logRetentionDays }))
  }

  /**
   * Each deploy leaves a copy of the code behind, and all functions of an account share one quota for
   * that. A version can go once its runs have ended and are past their retention.
   */
  async #deleteOldVersions({ name, durable }: DesiredFunction): Promise<void> {
    const { lambda } = this.clients
    try {
      const found = await allPages<FunctionConfiguration>(async (Marker) => {
        const page = await lambda.send(
          new ListVersionsByFunctionCommand({ FunctionName: name, ...(Marker && { Marker }) }),
        )
        return { items: page.Versions, next: page.NextMarker }
      })
      const versions = found
        .filter(({ Version }) => Version !== "$LATEST")
        .map(({ Version, LastModified }) => ({ number: Number(Version), published: Date.parse(LastModified!) }))
        .sort((a, b) => a.number - b.number)
      const replaced = versions.filter((_, index) => {
        const next = versions[index + 1]
        return next && Date.now() - next.published > OLD_VERSION_MS
      })
      await mapLimit(replaced, async ({ number }) => {
        const version = { FunctionName: name, Qualifier: String(number) }
        if (durable) {
          const { DurableExecutions: runs } = await lambda.send(
            new ListDurableExecutionsByFunctionCommand({ ...version, MaxItems: 1 }),
          )
          if (runs?.length !== 0) return
        }
        await lambda.send(new DeleteFunctionCommand(version))
      })
    } catch {
      // The deploy itself is done. The next one tries again.
    }
  }

  /** Lambda applies changes in the background and rejects new ones until it is done. */
  async #settled(
    name: string,
    { qualifier, allowFailed = false }: { qualifier?: string; allowFailed?: boolean } = {},
  ): Promise<void> {
    for (let waited = 0; waited < MAX_WAIT_MS; waited += RETRY_DELAY_MS) {
      const state = await this.clients.lambda.send(
        new GetFunctionConfigurationCommand({ FunctionName: name, ...(qualifier && { Qualifier: qualifier }) }),
      )
      if (!allowFailed && (state.State === "Failed" || state.LastUpdateStatus === "Failed")) {
        throw new PortaskError(`Lambda could not set it up: ${state.LastUpdateStatusReason ?? state.StateReason}`)
      }
      if (state.State !== "Pending" && state.LastUpdateStatus !== "InProgress") return
      await this.pause(RETRY_DELAY_MS)
    }
    throw new PortaskError("Lambda did not finish setting it up in two minutes")
  }

  /** Makes a call again for as long as AWS refuses it for a reason that passes by itself. */
  async retryWhile<T>(passes: Passes, run: () => Promise<T>): Promise<T> {
    for (let waited = 0; ; waited += RETRY_DELAY_MS) {
      try {
        return await run()
      } catch (error) {
        if (!passes(error as Error, waited)) throw error
        await this.pause(RETRY_DELAY_MS)
      }
    }
  }

  /** Stops unfinished runs too, because Lambda would keep the function until they end by themselves. */
  async deleteFunction({ name, durable }: Pick<ExistingFunction, "name" | "durable">): Promise<void> {
    if (!durable) {
      await orMissing(this.clients.lambda.send(new DeleteFunctionCommand({ FunctionName: name })))
      return
    }
    await this.stopRuns(name)
    await orMissing(this.clients.lambda.send(new DeleteFunctionCommand({ FunctionName: name })))
    // Catches a run that was started just before the delete.
    await this.pause(LOOKUP_DELAY_MS)
    await this.stopRuns(name)
  }

  async stopRuns(name: string): Promise<void> {
    const reason = { ErrorType: "PortaskError", ErrorMessage: "The task was deleted" }
    await mapLimit(await this.unfinishedRuns(name), (DurableExecutionArn) =>
      orMissing(this.clients.lambda.send(new StopDurableExecutionCommand({ DurableExecutionArn, Error: reason }))),
    )
  }

  async unfinishedRuns(name: string): Promise<string[]> {
    const { lambda } = this.clients
    // Lambda takes a list of statuses, but refuses more than one.
    const found = await mapLimit(UNFINISHED, (status) =>
      allPages(async (Marker) => {
        const query = { FunctionName: name, Statuses: [status], ...(Marker && { Marker }) }
        const page = await orMissing(lambda.send(new ListDurableExecutionsByFunctionCommand(query)))
        return {
          items: page?.DurableExecutions?.map(({ DurableExecutionArn }) => DurableExecutionArn!),
          next: page?.NextMarker,
        }
      }),
    )
    return [...new Set(found.flat())]
  }

  /** Lets an AWS service call a function, for one of that service's resources only. */
  async permit(name: string, service: string, sourceArn: string): Promise<void> {
    try {
      await this.retryWhile(isFunctionBusy, () =>
        this.clients.lambda.send(
          new AddPermissionCommand({
            FunctionName: name,
            Qualifier: ALIAS,
            StatementId: permissionId(service, sourceArn),
            Action: "lambda:InvokeFunction",
            Principal: service,
            SourceArn: sourceArn,
          }),
        ),
      )
    } catch (error) {
      // It has this very permission.
      if (!alreadyExists(error as Error)) throw error
    }
  }

  async revoke(name: string, service: string, sourceArn: string): Promise<void> {
    const StatementId = permissionId(service, sourceArn)
    await orMissing(
      this.clients.lambda.send(new RemovePermissionCommand({ FunctionName: name, Qualifier: ALIAS, StatementId })),
    )
  }

  async listMappings(): Promise<ExistingMapping[]> {
    const found = await allPages(async (Marker) => {
      const page = await this.clients.lambda.send(new ListEventSourceMappingsCommand({ ...(Marker && { Marker }) }))
      return { items: page.EventSourceMappings, next: page.NextMarker }
    })
    const prefix = this.functionArn(resourcePrefix(this.target))
    return mapLimit(
      found.filter(({ FunctionArn, State }) => FunctionArn?.startsWith(prefix) && State !== "Deleting"),
      async ({ UUID, EventSourceMappingArn, FunctionArn, EventSourceArn, BatchSize, ScalingConfig }) => {
        const tagged = await orMissing(
          this.clients.lambda.send(new ListTagsCommand({ Resource: EventSourceMappingArn! })),
        )
        return {
          id: UUID!,
          functionArn: FunctionArn!,
          queueArn: EventSourceArn ?? "",
          batchSize: BatchSize ?? 0,
          concurrency: ScalingConfig?.MaximumConcurrency,
          ours: isOurs(tagged?.Tags ?? {}, this.target),
        }
      },
    )
  }

  async putMapping(
    desired: { desired: DesiredFunction; queueArn: string; batchSize: number; concurrency?: number },
    id: string | undefined,
  ): Promise<void> {
    const { lambda } = this.clients
    const settings = {
      FunctionName: this.aliasArn(desired.desired.name),
      BatchSize: desired.batchSize,
      FunctionResponseTypes: ["ReportBatchItemFailures" as const],
      // Empty removes the limit.
      ScalingConfig: { ...(desired.concurrency !== undefined && { MaximumConcurrency: desired.concurrency }) },
    }
    if (id) {
      await this.retryWhile(isMappingEarly, () =>
        lambda.send(new UpdateEventSourceMappingCommand({ UUID: id, ...settings })),
      )
      return
    }
    const Tags = tagsFor(this.target)
    await this.retryWhile(isMappingEarly, () =>
      lambda.send(new CreateEventSourceMappingCommand({ ...settings, EventSourceArn: desired.queueArn, Tags })),
    )
  }

  async deleteMapping(id: string): Promise<void> {
    await this.retryWhile(isMappingEarly, () =>
      orMissing(this.clients.lambda.send(new DeleteEventSourceMappingCommand({ UUID: id }))),
    )
  }

  async getRole(): Promise<ExistingRole | undefined> {
    const { iam } = this.clients
    const RoleName = this.roleName
    const role = await orMissing(iam.send(new GetRoleCommand({ RoleName })))
    if (!role) return undefined
    const tags = Object.fromEntries((role.Role?.Tags ?? []).map(({ Key, Value }) => [Key, Value]))
    if (Object.entries(tagsFor(this.target)).some(([key, value]) => tags[key] !== value)) {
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
      matches: (wanted) =>
        sameJson(decoded(policy?.PolicyDocument), wanted) &&
        sameJson(decoded(role.Role!.AssumeRolePolicyDocument), trustPolicy),
      attached: (attached.AttachedPolicies ?? []).map(({ PolicyArn }) => PolicyArn!).sort(),
    }
  }

  async putRole(existing: ExistingRole | undefined, policy: string, policies: string[]): Promise<string> {
    const { iam } = this.clients
    const RoleName = this.roleName
    let arn = existing?.arn
    if (!arn) {
      const { Role: role } = await iam.send(
        new CreateRoleCommand({
          RoleName,
          AssumeRolePolicyDocument: trustPolicy,
          Description: `Runs the portask tasks and functions of ${this.target.app}/${this.target.stage}`,
          Tags: Object.entries(tagsFor(this.target)).map(([Key, Value]) => ({ Key, Value })),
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
        PolicyDocument: policy,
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
    const { iam } = this.clients
    const RoleName = this.roleName
    for (const PolicyArn of attached) await iam.send(new DetachRolePolicyCommand({ RoleName, PolicyArn }))
    await orMissing(iam.send(new DeleteRolePolicyCommand({ RoleName, PolicyName: POLICY_NAME })))
    await iam.send(new DeleteRoleCommand({ RoleName }))
  }

  /** `undefined` when the schedule group does not exist yet. */
  async listSchedules(): Promise<ExistingSchedule[] | undefined> {
    const { scheduler } = this.clients
    const GroupName = resourceGroup(this.target)
    const names = await orMissing(
      allPages(async (NextToken) => {
        const page = await scheduler.send(new ListSchedulesCommand({ GroupName, ...(NextToken && { NextToken }) }))
        return { items: page.Schedules?.map(({ Name }) => Name!), next: page.NextToken }
      }),
    )
    if (!names) return undefined
    const found = await mapLimit(names, async (Name) => {
      const schedule = await scheduler.send(new GetScheduleCommand({ GroupName, Name }))
      return {
        name: Name,
        expression: schedule.ScheduleExpression ?? "",
        timezone: schedule.ScheduleExpressionTimezone ?? "UTC",
        roleArn: schedule.Target?.RoleArn ?? "",
        targetArn: schedule.Target?.Arn ?? "",
        deadLetterArn: schedule.Target?.DeadLetterConfig?.Arn,
      }
    })
    // Leave alone anything else that lives in a group with this name.
    const ours = this.functionArn(resourcePrefix(this.target))
    return found.filter(({ targetArn }) => targetArn.startsWith(ours))
  }

  async createScheduleGroup(): Promise<void> {
    await this.clients.scheduler.send(
      new CreateScheduleGroupCommand({
        Name: resourceGroup(this.target),
        Tags: Object.entries(tagsFor(this.target)).map(([Key, Value]) => ({ Key, Value })),
      }),
    )
  }

  async putSchedule(
    desired: DesiredSchedule,
    target: Pick<ExistingSchedule, "targetArn" | "roleArn" | "deadLetterArn">,
    exists: boolean,
  ): Promise<void> {
    const schedule = {
      GroupName: resourceGroup(this.target),
      Name: desired.name,
      ScheduleExpression: desired.expression,
      ScheduleExpressionTimezone: desired.timezone,
      FlexibleTimeWindow: { Mode: "OFF" as const },
      Target: {
        Arn: target.targetArn,
        RoleArn: target.roleArn,
        ...(target.deadLetterArn && { DeadLetterConfig: { Arn: target.deadLetterArn } }),
        // Scheduler fills in the time. The input is worked out from it.
        Input: JSON.stringify({ portask: 1, scheduledAt: "<aws.scheduler.scheduled-time>" }),
      },
    }
    await this.retryWhile(isRoleNew, () =>
      this.clients.scheduler.send(
        exists ? new UpdateScheduleCommand(schedule) : (new CreateScheduleCommand(schedule) as never),
      ),
    )
  }

  async deleteSchedule(name: string): Promise<void> {
    await orMissing(
      this.clients.scheduler.send(new DeleteScheduleCommand({ GroupName: resourceGroup(this.target), Name: name })),
    )
  }

  /** Deletes the group unless it still holds schedules, because deleting it would delete those too. */
  async deleteScheduleGroup(): Promise<void> {
    const { scheduler } = this.clients
    const GroupName = resourceGroup(this.target)
    const left = await orMissing(scheduler.send(new ListSchedulesCommand({ GroupName })))
    if (left?.Schedules?.length === 0)
      await orMissing(scheduler.send(new DeleteScheduleGroupCommand({ Name: GroupName })))
  }

  get roleName(): string {
    return roleName(this.target, this.location)
  }

  aliasArn(name: string): string {
    return aliasArn(this.location, name)
  }

  functionArn(name: string): string {
    return functionArn(this.location, name)
  }

  /** An ARN of a service that writes them without a resource type. */
  arn(service: string, resource: string): string {
    const { partition, region, account } = this.location
    return `arn:${partition}:${service}:${region}:${account}:${resource}`
  }

  /** How API Gateway wants to be told about a function. */
  integrationUri(name: string): string {
    const { partition, region } = this.location
    return `arn:${partition}:apigateway:${region}:lambda:path/2015-03-31/functions/${this.aliasArn(name)}/invocations`
  }
}

/** Whether an error passes by itself, after this many milliseconds of trying. */
type Passes = (error: Error, waited: number) => boolean

/**
 * A new role or permission takes a few seconds to work everywhere. Until then AWS says that the role
 * can't be assumed, or that it lacks a permission for the function's network, encryption key or queue.
 */
const isRoleNew: Passes = ({ message }, waited) =>
  waited < 30_000 && /assume|CreateNetworkInterface|CreateGrant|permissions? to call/i.test(message)

/**
 * Lambda refuses to change a mapping that is still being changed, or to replace one that is still
 * being deleted. And it can take SQS a minute to tell Lambda about a new queue or its new settings.
 */
const isMappingEarly: Passes = (error, waited) =>
  isRoleNew(error, waited) ||
  (waited < MAX_WAIT_MS &&
    (["ResourceInUseException", "ResourceConflictException"].includes(error.name) ||
      /NonExistentQueue|visibility timeout/i.test(error.message)))

/** Lambda has one error for "it exists" and "something else is changing it". */
const alreadyExists = ({ name, message }: Error): boolean =>
  name === "ResourceConflictException" && /already exists/i.test(message)

const isFunctionBusy: Passes = (error, waited) =>
  error.name === "ResourceConflictException" && !alreadyExists(error) && waited < MAX_WAIT_MS

/** Names a permission by what it allows. That also shows which permissions were made by a deploy. */
export const permissionId = (service: string, sourceArn: string): string =>
  `portask-${hash(`${service} ${sourceArn}`).slice(0, 32)}`

function configuration(desired: DesiredFunction, roleArn: string) {
  return {
    FunctionName: desired.name,
    Description: description(desired),
    Runtime: RUNTIME,
    Handler: "index.handler",
    Role: roleArn,
    MemorySize: desired.memory,
    Timeout: desired.timeout,
    Environment: { Variables: desired.environment },
    ...(desired.deadLetterArn && { DeadLetterConfig: { TargetArn: desired.deadLetterArn } }),
    ...(desired.durable && {
      DurableConfig: {
        ExecutionTimeout: desired.durable.executionTimeout,
        RetentionPeriodInDays: desired.durable.retentionDays,
      },
    }),
    // Empty lists take a function back out of a VPC.
    VpcConfig: { SubnetIds: desired.vpc?.subnetIds ?? [], SecurityGroupIds: desired.vpc?.securityGroupIds ?? [] },
  } as const
}

const description = ({ kind, id, fingerprint }: DesiredFunction): string => `portask ${kind} ${id} [${fingerprint}]`

const readPermissions = (policy: string | undefined): ReadonlySet<string> => {
  const { Statement = [] } = JSON.parse(policy ?? "{}") as { Statement?: { Sid?: string }[] }
  return new Set(Statement.flatMap(({ Sid }) => Sid ?? []))
}

const readFingerprint = (description: string | undefined): string | undefined =>
  /\[([0-9a-f]{32})\]$/.exec(description ?? "")?.[1]

/** IAM returns policies URL-encoded. */
const decoded = (policy: string | undefined): string | undefined => policy && decodeURIComponent(policy)
