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
  runs: { function: string; arn: string; version?: string }[] = []
  /** Retention in days by log group. `undefined` means forever. */
  logGroups = new Map<string, number | undefined>()
  writes: string[] = []
  /** How many times to claim that a new role can't be assumed yet. */
  roleDelay = 0

  readonly clients: Clients = {
    region: REGION,
    lambda: this.#client(),
    logs: this.#client(),
    iam: this.#client(),
    scheduler: this.#client(),
    sts: this.#client(),
  } as unknown as Clients

  #client() {
    return {
      send: async (command: { constructor: { name: string }; input: any }) => {
        const name = command.constructor.name.replace(/Command$/, "") as keyof typeof this.handlers
        if (!/^(Get|List)/.test(name)) this.writes.push(name)
        const handler = this.handlers[name]
        if (!handler) throw new Error(`FakeAws has no ${name}`)
        return structuredClone(handler(command.input))
      },
    }
  }

  #function = (name: string) => this.functions.get(name) ?? fail("ResourceNotFoundException")
  #role = (name: string) => this.roles.get(name) ?? fail("NoSuchEntityException")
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
    ListTags: ({ Resource }) => ({ Tags: this.#function(Resource.split(":")[6])!.tags }),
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
    ListDurableExecutionsByFunction: ({ FunctionName, Qualifier, Marker }) => {
      const index = Number(Marker ?? 0)
      const all = this.runs.filter((run) => run.function === FunctionName && (!Qualifier || run.version === Qualifier))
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
  }
}
