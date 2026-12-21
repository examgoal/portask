import { createHash } from "node:crypto"
import type { Clients } from "../src/deploy/index.ts"

const ACCOUNT = "123456789012"
const REGION = "eu-west-1"

const fail = (name: string, message = name) => {
  throw Object.assign(new Error(message), { name })
}

const hash = (zip: Uint8Array) => createHash("sha256").update(zip).digest("base64")

interface FakeFunction {
  latest: Record<string, any>
  versions: Record<string, any>[]
  alias?: string
  tags: Record<string, string>
}

/** Just enough of AWS, in memory, to check what a deploy leaves behind. Records every changing call. */
export class FakeAws {
  functions = new Map<string, FakeFunction>()
  roles = new Map<string, Record<string, any>>()
  groups = new Map<string, Map<string, Record<string, any>>>()
  /** Unfinished runs. */
  runs: { function: string; arn: string; version?: string; status?: string }[] = []
  /** Retention in days by log group. `undefined` means forever. */
  logGroups = new Map<string, number | undefined>()
  writes: string[] = []
  /** Lets AWS services call a function: the source ARNs by function. */
  permissions = new Map<string, Map<string, string>>()
  mappings = new Map<string, Record<string, any>>()
  /** Read on their own, because Lambda doesn't list them with the mappings. */
  mappingTags = new Map<string, Record<string, string>>()
  topics = new Map<string, Record<string, string>>()
  subscriptions = new Map<string, { TopicArn: string; Protocol: string; Endpoint: string }>()
  queues = new Map<string, { attributes: Record<string, string>; tags: Record<string, string> }>()
  rules = new Map<string, Record<string, any>>()
  apis = new Map<string, { api: Record<string, any>; stage: boolean; routes: any[]; integrations: any[] }>()
  /** Names of commands that this user may not send. */
  denied = new Set<string>()
  #ids = 0
  /** How many times to claim that a new role can't be assumed yet. */
  roleDelay = 0

  readonly clients: Clients = {
    region: REGION,
    lambda: this.#client(),
    logs: this.#client(),
    iam: this.#client(),
    scheduler: this.#client(),
    sts: this.#client(),
    api: this.#client(),
    sns: this.#client(),
    sqs: this.#client(),
    events: this.#client(),
  } as unknown as Clients

  #client() {
    return {
      send: async (command: { constructor: { name: string }; input: any }) => {
        const name = command.constructor.name.replace(/Command$/, "") as keyof typeof this.handlers
        if (!/^(Get|List)/.test(name)) this.writes.push(name)
        const handler = this.handlers[name]
        if (this.denied.has(name)) fail("AccessDeniedException")
        if (!handler) throw new Error(`FakeAws has no ${name}`)
        return structuredClone(handler(command.input))
      },
    }
  }

  #function = (name: string) => this.functions.get(name) ?? fail("ResourceNotFoundException")
  #role = (name: string) => this.roles.get(name) ?? fail("NoSuchEntityException")
  #api = (id: string) => this.apis.get(id) ?? fail("NotFoundException")
  #queue = (url: string) => this.queues.get(url.split("/").at(-1)!) ?? fail("QueueDoesNotExist")
  #id = (prefix: string) => `${prefix}${++this.#ids}`
  #group = (name: string) => this.groups.get(name) ?? fail("ResourceNotFoundException")

  handlers: Record<string, (input: any) => any> = {
    GetCallerIdentity: () => ({ Account: ACCOUNT, Arn: `arn:aws:iam::${ACCOUNT}:user/dev` }),

    ListFunctions: ({ Marker }) => {
      // One function per page, to exercise paging.
      const index = Number(Marker ?? 0)
      const all = [...this.functions.values()].map(({ latest }) => latest)
      return {
        Functions: all.slice(index, index + 1),
        ...(index + 1 < all.length && { NextMarker: String(index + 1) }),
      }
    },
    ListTags: ({ Resource }) => {
      const [, , , , , kind, name] = Resource.split(":")
      if (kind === "function") return { Tags: this.#function(name)!.tags }
      return { Tags: this.mappingTags.get(name) ?? {} }
    },
    GetPolicy: ({ FunctionName, Qualifier }) => {
      if (Qualifier !== "live" || !this.#function(FunctionName)!.alias) fail("ResourceNotFoundException")
      const statements = this.permissions.get(FunctionName)
      if (!statements?.size) fail("ResourceNotFoundException")
      return {
        Policy: JSON.stringify({ Version: "2012-10-17", Statement: [...statements!.keys()].map((Sid) => ({ Sid })) }),
      }
    },
    GetFunctionConfiguration: ({ FunctionName, Qualifier }) => {
      const { latest, versions, alias } = this.#function(FunctionName)!
      if (Qualifier === undefined) return latest
      const version = Qualifier === "live" ? (alias ?? fail("ResourceNotFoundException")) : Qualifier
      return versions[Number(version) - 1]
    },
    CreateFunction: ({ Code, Tags, ...config }) => {
      if (this.roleDelay-- > 0) {
        fail("InvalidParameterValueException", "The role defined for the function cannot be assumed by Lambda.")
      }
      if (config.DeadLetterConfig?.TargetArn === "") {
        fail("InvalidParameterValueException", "Invalid dead letter queue ARN: ARNs must start with 'arn:': ")
      }
      const latest = {
        ...config,
        FunctionArn: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${config.FunctionName}`,
        State: "Active",
        LastUpdateStatus: "Successful",
        zip: Code.ZipFile,
        CodeSha256: hash(Code.ZipFile),
      }
      this.functions.set(config.FunctionName, { latest, versions: [], tags: Tags })
      return latest
    },
    UpdateFunctionCode: ({ FunctionName, ZipFile, Architectures }) =>
      Object.assign(this.#function(FunctionName)!.latest, {
        zip: ZipFile,
        CodeSha256: hash(ZipFile),
        Architectures,
        LastUpdateStatus: "Successful",
      }),
    UpdateFunctionConfiguration: ({ FunctionName, ...config }) =>
      Object.assign(this.#function(FunctionName)!.latest, config, { LastUpdateStatus: "Successful" }),
    PublishVersion: ({ FunctionName }) => {
      const { latest, versions } = this.#function(FunctionName)!
      const version = { ...latest, Version: String(versions.length + 1), LastModified: new Date().toISOString() }
      versions.push(version)
      return version
    },
    ListVersionsByFunction: ({ FunctionName }) => ({
      Versions: [{ Version: "$LATEST" }, ...this.#function(FunctionName)!.versions.filter(({ deleted }) => !deleted)],
    }),
    CreateAlias: ({ FunctionName, FunctionVersion }) => void (this.#function(FunctionName)!.alias = FunctionVersion),
    UpdateAlias: ({ FunctionName, FunctionVersion }) => void (this.#function(FunctionName)!.alias = FunctionVersion),
    // Like Lambda, keep a function for as long as it has unfinished runs.
    DeleteFunction: ({ FunctionName, Qualifier }) => {
      if (Qualifier) return void (this.#function(FunctionName)!.versions[Number(Qualifier) - 1]!.deleted = true)
      if (this.runs.some((run) => run.function === FunctionName))
        this.#function(FunctionName)!.latest.State = "Deleting"
      else this.functions.delete(FunctionName)
    },
    // One run per page, to exercise paging.
    ListDurableExecutionsByFunction: ({ FunctionName, Qualifier, Statuses, Marker }) => {
      if (Statuses?.length > 1) fail("InvalidParameterValueException", "Cannot filter by more than one status")
      const index = Number(Marker ?? 0)
      const all = this.runs.filter(
        (run) =>
          run.function === FunctionName &&
          (!Qualifier || run.version === Qualifier) &&
          (!Statuses || Statuses.includes(run.status ?? "RUNNING")),
      )
      return {
        DurableExecutions: all.slice(index, index + 1).map(({ arn }) => ({ DurableExecutionArn: arn })),
        ...(index + 1 < all.length && { NextMarker: String(index + 1) }),
      }
    },
    StopDurableExecution: ({ DurableExecutionArn }) => {
      const stopped = this.runs.find(({ arn }) => arn === DurableExecutionArn)!
      this.runs = this.runs.filter((run) => run !== stopped)
      const left = this.runs.some((run) => run.function === stopped.function)
      if (!left && this.functions.get(stopped.function)?.latest.State === "Deleting") {
        this.functions.delete(stopped.function)
      }
      return {}
    },

    CreateLogGroup: ({ logGroupName }) => {
      if (this.logGroups.has(logGroupName)) fail("ResourceAlreadyExistsException")
      this.logGroups.set(logGroupName, undefined)
    },
    PutRetentionPolicy: ({ logGroupName, retentionInDays }) => void this.logGroups.set(logGroupName, retentionInDays),

    GetRole: ({ RoleName }) => {
      const role = this.#role(RoleName)!
      // Like IAM, answer with the principals in another order each time.
      const policy = JSON.parse(decodeURIComponent(role.AssumeRolePolicyDocument))
      policy.Statement?.[0].Principal.Service.reverse()
      role.AssumeRolePolicyDocument = encodeURIComponent(JSON.stringify(policy))
      return { Role: role }
    },
    CreateRole: ({ RoleName, AssumeRolePolicyDocument, Tags }) => {
      const role = {
        Arn: `arn:aws:iam::${ACCOUNT}:role/${RoleName}`,
        AssumeRolePolicyDocument: encodeURIComponent(AssumeRolePolicyDocument),
        Tags,
        attached: [] as string[],
      }
      this.roles.set(RoleName, role)
      return { Role: role }
    },
    UpdateAssumeRolePolicy: ({ RoleName, PolicyDocument }) =>
      void (this.#role(RoleName)!.AssumeRolePolicyDocument = encodeURIComponent(PolicyDocument)),
    GetRolePolicy: ({ RoleName }) => ({
      PolicyDocument: this.#role(RoleName)!.policy ?? fail("NoSuchEntityException"),
    }),
    PutRolePolicy: ({ RoleName, PolicyDocument }) =>
      void (this.#role(RoleName)!.policy = encodeURIComponent(PolicyDocument)),
    DeleteRolePolicy: ({ RoleName }) => void delete this.#role(RoleName)!.policy,
    ListAttachedRolePolicies: ({ RoleName }) => ({
      AttachedPolicies: this.#role(RoleName)!.attached.map((PolicyArn: string) => ({ PolicyArn })),
    }),
    AttachRolePolicy: ({ RoleName, PolicyArn }) => void this.#role(RoleName)!.attached.push(PolicyArn),
    DetachRolePolicy: ({ RoleName, PolicyArn }) => {
      const role = this.#role(RoleName)!
      role.attached = role.attached.filter((arn: string) => arn !== PolicyArn)
    },
    DeleteRole: ({ RoleName }) => void this.roles.delete(RoleName),

    ListSchedules: ({ GroupName }) => ({
      Schedules: [...this.#group(GroupName)!.keys()].map((Name) => ({ Name })),
    }),
    GetSchedule: ({ GroupName, Name }) => this.#group(GroupName)!.get(Name) ?? fail("ResourceNotFoundException"),
    CreateScheduleGroup: ({ Name }) => void this.groups.set(Name, new Map()),
    CreateSchedule: (input) => void this.#group(input.GroupName)!.set(input.Name, input),
    UpdateSchedule: (input) => void this.#group(input.GroupName)!.set(input.Name, input),
    DeleteSchedule: ({ GroupName, Name }) => void this.#group(GroupName)!.delete(Name),
    DeleteScheduleGroup: ({ Name }) => void this.groups.delete(Name),

    // Lambda knows a permission by its id, and refuses to add the same one twice.
    AddPermission: ({ FunctionName, Qualifier, StatementId, Principal, SourceArn }) => {
      if (Qualifier !== "live" || !this.#function(FunctionName)!.alias) fail("ResourceNotFoundException")
      const statements = this.permissions.get(FunctionName) ?? new Map()
      if (statements.has(StatementId)) fail("ResourceConflictException", "The statement id provided already exists.")
      this.permissions.set(FunctionName, statements.set(StatementId, `${Principal} ${SourceArn}`))
    },
    RemovePermission: ({ FunctionName, StatementId }) => {
      this.#function(FunctionName)
      if (!this.permissions.get(FunctionName)?.delete(StatementId)) fail("ResourceNotFoundException")
    },
    ListEventSourceMappings: () => ({ EventSourceMappings: [...this.mappings.values()] }),
    CreateEventSourceMapping: ({ FunctionName, Tags, ...rest }) => {
      this.#checkMapping(FunctionName, rest.EventSourceArn)
      const UUID = this.#id("mapping-")
      this.addMapping({ UUID, FunctionArn: FunctionName, ...rest })
      this.mappingTags.set(UUID, Tags)
    },
    UpdateEventSourceMapping: ({ UUID, FunctionName, ...rest }) => {
      const mapping = this.mappings.get(UUID)!
      this.#checkMapping(FunctionName, mapping.EventSourceArn)
      Object.assign(mapping, rest)
    },
    DeleteEventSourceMapping: ({ UUID }) => void this.mappings.delete(UUID),

    ListTopics: ({ NextToken }) => {
      const index = Number(NextToken ?? 0)
      const all = [...this.topics.keys()]
      return {
        Topics: all.slice(index, index + 1).map((TopicArn) => ({ TopicArn })),
        ...(index + 1 < all.length && { NextToken: String(index + 1) }),
      }
    },
    // SNS and EventBridge spell the ARN differently.
    ListTagsForResource: ({ ResourceArn, ResourceARN }) => {
      const tags = ResourceArn ? this.topics.get(ResourceArn) : this.rules.get(ResourceARN)?.tags
      return { Tags: Object.entries(tags ?? fail("ResourceNotFoundException")).map(([Key, Value]) => ({ Key, Value })) }
    },
    CreateTopic: ({ Name, Tags }) => {
      const tags = Object.fromEntries(Tags.map(({ Key, Value }: any) => [Key, Value]))
      this.topics.set(`arn:aws:sns:${REGION}:${ACCOUNT}:${Name}`, tags)
    },
    DeleteTopic: ({ TopicArn }) => void this.topics.delete(TopicArn),
    ListSubscriptions: () => ({
      Subscriptions: [...this.subscriptions].map(([SubscriptionArn, rest]) => ({ SubscriptionArn, ...rest })),
    }),
    Subscribe: (input) => {
      // SNS tests the permission when a function is subscribed.
      const name = input.Endpoint.split(":")[6]
      if (![...(this.permissions.get(name)?.values() ?? [])].includes(`sns.amazonaws.com ${input.TopicArn}`)) {
        fail("InvalidParameterException", "Endpoint is not reachable")
      }
      const isSame = (item: { TopicArn: string; Endpoint: string }) =>
        item.TopicArn === input.TopicArn && item.Endpoint === input.Endpoint
      if (![...this.subscriptions.values()].some(isSame)) this.subscriptions.set(this.#id("subscription-"), input)
    },
    Unsubscribe: ({ SubscriptionArn }) => void this.subscriptions.delete(SubscriptionArn),

    ListQueues: ({ QueueNamePrefix }) => ({
      QueueUrls: [...this.queues.keys()]
        .filter((name) => name.startsWith(QueueNamePrefix))
        .map((name) => `https://sqs.${REGION}.amazonaws.com/${ACCOUNT}/${name}`),
    }),
    GetQueueUrl: ({ QueueName }) => {
      const QueueUrl = `https://sqs.${REGION}.amazonaws.com/${ACCOUNT}/${QueueName}`
      this.#queue(QueueUrl)
      return { QueueUrl }
    },
    TagQueue: ({ QueueUrl, Tags }) => void Object.assign(this.#queue(QueueUrl)!.tags, Tags),
    GetQueueAttributes: ({ QueueUrl }) => ({ Attributes: this.#queue(QueueUrl)!.attributes }),
    ListQueueTags: ({ QueueUrl }) => ({ Tags: this.#queue(QueueUrl)!.tags }),
    CreateQueue: ({ QueueName, Attributes, tags }) => {
      // SQS checks that the dead letter queue exists, and writes the policy in its own words.
      this.queues.set(QueueName, { attributes: this.#redrive(Attributes), tags })
    },
    SetQueueAttributes: ({ QueueUrl, Attributes }) =>
      void Object.assign(this.#queue(QueueUrl)!.attributes, this.#redrive(Attributes)),
    DeleteQueue: ({ QueueUrl }) => void this.queues.delete(QueueUrl.split("/").at(-1)),

    ListEventBuses: () => ({ EventBuses: [{ Name: "default" }, { Name: "orders" }] }),
    ListRules: ({ EventBusName, NamePrefix }) => ({
      Rules: [...this.rules.values()].filter(
        (rule) => rule.EventBusName === EventBusName && rule.Name.startsWith(NamePrefix),
      ),
    }),
    ListTargetsByRule: ({ Rule, EventBusName }) => ({
      Targets: this.rules.get(this.#ruleArn(Rule, EventBusName))!.targets,
    }),
    PutRule: ({ Tags, ...rule }) => {
      const Arn = this.#ruleArn(rule.Name, rule.EventBusName)
      const existing = this.rules.get(Arn)
      const tags = existing?.tags ?? Object.fromEntries((Tags ?? []).map(({ Key, Value }: any) => [Key, Value]))
      this.rules.set(Arn, { targets: [], ...existing, ...rule, Arn, tags })
    },
    PutTargets: ({ Rule, EventBusName, Targets }) => {
      this.rules.get(this.#ruleArn(Rule, EventBusName))!.targets = Targets
      return { FailedEntryCount: 0, FailedEntries: [] }
    },
    RemoveTargets: ({ Rule, EventBusName }) => {
      this.rules.get(this.#ruleArn(Rule, EventBusName))!.targets = []
      return {}
    },
    DeleteRule: ({ Name, EventBusName }) => {
      const arn = this.#ruleArn(Name, EventBusName)
      if (this.rules.get(arn)!.targets.length > 0) fail("ValidationException", "Rule can't be deleted: it has targets")
      this.rules.delete(arn)
    },

    GetApis: () => ({ Items: [...this.apis.values()].map(({ api }) => api) }),
    CreateApi: (input) => {
      const ApiId = this.#id("api")
      const api = { ...input, ApiId, ApiEndpoint: `https://${ApiId}.execute-api.${REGION}.amazonaws.com` }
      this.apis.set(ApiId, { api, stage: false, routes: [], integrations: [] })
      return api
    },
    UpdateApi: ({ ApiId, ...rest }) => void Object.assign(this.#api(ApiId)!.api, rest),
    DeleteCorsConfiguration: ({ ApiId }) => void delete this.#api(ApiId)!.api.CorsConfiguration,
    DeleteApi: ({ ApiId }) => void this.apis.delete(ApiId),
    GetStage: ({ ApiId }) => (this.#api(ApiId)!.stage ? {} : fail("NotFoundException")),
    CreateStage: ({ ApiId }) => void (this.#api(ApiId)!.stage = true),
    GetRoutes: ({ ApiId }) => ({ Items: this.#api(ApiId)!.routes }),
    GetIntegrations: ({ ApiId }) => ({ Items: this.#api(ApiId)!.integrations }),
    CreateIntegration: ({ ApiId, ...rest }) => {
      const integration = { ...rest, IntegrationId: this.#id("integration") }
      this.#api(ApiId)!.integrations.push(integration)
      return integration
    },
    DeleteIntegration: ({ ApiId, IntegrationId }) => {
      const api = this.#api(ApiId)!
      if (api.routes.some(({ Target }) => Target === `integrations/${IntegrationId}`)) fail("ConflictException")
      api.integrations = api.integrations.filter((item) => item.IntegrationId !== IntegrationId)
    },
    CreateRoute: ({ ApiId, ...rest }) => {
      const { routes } = this.#api(ApiId)!
      if (routes.some(({ RouteKey }) => RouteKey === rest.RouteKey)) fail("ConflictException", "Route already exists")
      routes.push({ ...rest, RouteId: this.#id("route") })
    },
    UpdateRoute: ({ ApiId, RouteId, ...rest }) =>
      void Object.assign(
        this.#api(ApiId)!.routes.find((route) => route.RouteId === RouteId),
        rest,
      ),
    DeleteRoute: ({ ApiId, RouteId }) => {
      const api = this.#api(ApiId)!
      api.routes = api.routes.filter((route) => route.RouteId !== RouteId)
    },
  }

  #ruleArn = (name: string, bus: string) =>
    `arn:aws:events:${REGION}:${ACCOUNT}:rule/${bus === "default" ? "" : `${bus}/`}${name}`

  /** A mapping as Lambda lists it, for one that a test makes by hand too. */
  addMapping(mapping: { UUID: string; FunctionArn: string; EventSourceArn: string; [setting: string]: unknown }) {
    const EventSourceMappingArn = `arn:aws:lambda:${REGION}:${ACCOUNT}:event-source-mapping:${mapping.UUID}`
    this.mappings.set(mapping.UUID, { State: "Enabled", EventSourceMappingArn, ...mapping })
  }

  #checkMapping(functionArn: string, queueArn: string) {
    const queue = this.queues.get(queueArn.split(":").at(-1)!)
    if (!queue) return fail("InvalidParameterValueException", "SQS Error Code: AWS.SimpleQueueService.NonExistentQueue")
    const visibility = Number(queue.attributes.VisibilityTimeout ?? 30)
    const { Timeout } = this.#function(functionArn.split(":")[6]!)!.latest
    if (visibility >= Timeout) return
    fail(
      "InvalidParameterValueException",
      `Queue visibility timeout: ${visibility} seconds is less than Function timeout: ${Timeout} seconds`,
    )
  }

  #redrive({ RedrivePolicy, ...rest }: Record<string, string>): Record<string, string> {
    if (!RedrivePolicy) return rest
    const { deadLetterTargetArn, maxReceiveCount } = JSON.parse(RedrivePolicy)
    if (!this.queues.has(deadLetterTargetArn.split(":").at(-1))) {
      fail(
        "InvalidParameterValue",
        "Value for parameter RedrivePolicy is invalid. Reason: Dead letter target does not exist.",
      )
    }
    return {
      ...rest,
      RedrivePolicy: `{"maxReceiveCount":"${maxReceiveCount}","deadLetterTargetArn":"${deadLetterTargetArn}"}`,
    }
  }
}
