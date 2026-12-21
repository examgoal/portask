import { type AnyFunction, type AnyTask, isFunction, PortaskError } from "portask"
import { ALIAS, functionName, hash, type Location, resourcePrefix, shorten, type Target } from "../naming.ts"
import type { AwsOptions } from "../options.ts"
import type { Bundle } from "./bundle.ts"
import { toAwsCron } from "./cron.ts"

export const RUNTIME = "nodejs24.x"

export interface DesiredFunction {
  name: string
  id: string
  kind: "task" | "function"
  /** `undefined` means the role portask manages. */
  role: string | undefined
  policies: string[]
  memory: number
  timeout: number
  architecture: "arm64" | "x86_64"
  logRetentionDays: number | false
  deadLetterArn: string | undefined
  /** Only for tasks. Lambda can't change afterwards whether a function is durable. */
  durable: { executionTimeout: number; retentionDays: number } | undefined
  environment: Record<string, string>
  vpc: { subnetIds: string[]; securityGroupIds: string[] } | undefined
  /** Changes whenever the code or a setting does. Stored on the function to spot changes. */
  fingerprint: string
}

export interface DesiredSchedule {
  name: string
  expression: string
  timezone: string
}

/** The only periods CloudWatch accepts. */
const LOG_RETENTION_DAYS = [
  1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653,
]
/** Lambda's limit for all names and values of a function together. */
const MAX_ENVIRONMENT_BYTES = 4_096
/** Set by Lambda itself, which refuses functions that define them. */
const RESERVED_VARIABLES = new Set([
  "_HANDLER",
  "_X_AMZN_TRACE_ID",
  "AWS_ACCESS_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_DEFAULT_REGION",
  "AWS_EXECUTION_ENV",
  "AWS_LAMBDA_FUNCTION_MEMORY_SIZE",
  "AWS_LAMBDA_FUNCTION_NAME",
  "AWS_LAMBDA_FUNCTION_VERSION",
  "AWS_LAMBDA_INITIALIZATION_TYPE",
  "AWS_LAMBDA_LOG_GROUP_NAME",
  "AWS_LAMBDA_LOG_STREAM_NAME",
  "AWS_LAMBDA_RUNTIME_API",
  "AWS_REGION",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "LAMBDA_RUNTIME_DIR",
  "LAMBDA_TASK_ROOT",
])

/** Seconds. API Gateway stops waiting after 30, so an endpoint gains nothing from more. */
const MAX_HTTP_TIMEOUT = 30

export function describeFunction(
  definition: AnyTask | AnyFunction,
  bundle: Bundle,
  target: Target,
  shared: AwsOptions | undefined,
  environment: Record<string, string>,
): DesiredFunction {
  const { id } = definition
  const own = definition.platform.aws
  const options: AwsOptions = { ...shared, ...own }
  const kind = isFunction(definition) ? "function" : "task"
  const isHttp = isFunction(definition) && definition.kind === "http"
  const { memory = 512, architecture = "arm64", retentionDays = 14, logRetentionDays = 30 } = options
  // A setting for the whole project may be meant for its tasks.
  const timeout = isHttp
    ? (own?.timeout ?? Math.min(shared?.timeout ?? MAX_HTTP_TIMEOUT, MAX_HTTP_TIMEOUT))
    : (options.timeout ?? (kind === "task" ? 300 : 60))
  const check = (name: string, value: number, min: number, max: number) => {
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new PortaskError(
        `platform.aws.${name} of ${kind} "${id}" must be a whole number from ${min} to ${max}, got ${value}`,
      )
    }
  }
  check("memory", memory, 128, 10_240)
  check("timeout", timeout, 1, isHttp ? MAX_HTTP_TIMEOUT : 900)
  check("retentionDays", retentionDays, 1, 90)
  if (logRetentionDays !== false && !LOG_RETENTION_DAYS.includes(logRetentionDays)) {
    throw new PortaskError(
      `platform.aws.logRetentionDays of ${kind} "${id}" must be false or one of ${LOG_RETENTION_DAYS.join(", ")}, got ${logRetentionDays}`,
    )
  }
  const { deadLetterArn } = options
  if (deadLetterArn !== undefined) checkDeadLetterArn(definition, deadLetterArn)
  const settings = {
    name: functionName(target, id),
    id,
    kind: kind as DesiredFunction["kind"],
    role: options.role,
    policies: [...new Set([...(shared?.policies ?? []), ...(own?.policies ?? [])])].sort(),
    memory,
    timeout,
    architecture,
    logRetentionDays,
    deadLetterArn,
    durable: isFunction(definition)
      ? undefined
      : { executionTimeout: Math.ceil(definition.maxDurationMs / 1_000), retentionDays },
    environment: {
      // Reads the bundle's source map, so stack traces point at your code.
      NODE_OPTIONS: "--enable-source-maps",
      ...environment,
      ...shared?.environment,
      ...own?.environment,
    },
    vpc: options.vpc,
  }
  checkEnvironment(`${kind} "${id}"`, settings.environment)
  const fingerprint = hash(JSON.stringify([RUNTIME, bundle.hash, settings])).slice(0, 32)
  return { ...settings, fingerprint }
}

function checkDeadLetterArn(definition: AnyTask | AnyFunction, arn: string): void {
  const service = /^arn:[^:]+:(sqs|sns):[^:]+:\d+:[^:]+$/.exec(arn)?.[1]
  if (!service) {
    throw new PortaskError(
      `platform.aws.deadLetterArn of "${definition.id}" must be the ARN of an SQS queue or SNS topic, got "${arn}"`,
    )
  }
  if (service === "sns" && describeSchedule(definition)) {
    throw new PortaskError(
      `"${definition.id}" has a schedule, and AWS can only send failed schedules to a queue. Use an SQS queue as its deadLetterArn.`,
    )
  }
}

/** Lambda would refuse these too, but only in the middle of a deploy. */
function checkEnvironment(what: string, environment: Record<string, string>): void {
  const reserved = Object.keys(environment).filter((name) => RESERVED_VARIABLES.has(name))
  if (reserved.length > 0) {
    throw new PortaskError(`Lambda sets ${reserved.join(", ")} itself, so ${what} can't. Use another name.`)
  }
  const bytes = Buffer.byteLength(Object.entries(environment).flat().join(""))
  if (bytes > MAX_ENVIRONMENT_BYTES) {
    throw new PortaskError(
      `The environment variables of ${what} take ${bytes} bytes, over Lambda's limit of ${MAX_ENVIRONMENT_BYTES}. Read large values in your code instead, for example from Secrets Manager.`,
    )
  }
}

export function describeSchedule(definition: AnyTask | AnyFunction): DesiredSchedule | undefined {
  const schedule = "schedule" in definition ? definition.schedule : undefined
  if (!schedule) return undefined
  return { name: definition.id, expression: toAwsCron(schedule.cron), timezone: schedule.timezone }
}

export const tagsFor = ({ app, stage }: Target): Record<string, string> => ({
  "portask:app": app,
  "portask:stage": stage,
})

export const isOurs = (tags: Record<string, string | undefined>, target: Target): boolean =>
  Object.entries(tagsFor(target)).every(([key, value]) => tags[key] === value)

/** Names what there is one of per stage: the schedule group and the HTTP API. */
export const resourceGroup = ({ app, stage }: Target): string => `${app}_${stage}`

export const functionArn = ({ partition, region, account }: Location, name: string): string =>
  `arn:${partition}:lambda:${region}:${account}:function:${name}`

export const aliasArn = (location: Location, name: string): string => `${functionArn(location, name)}:${ALIAS}`

/** IAM roles are global but functions are regional, so the region is part of the role's name. */
export const roleName = (target: Target, { region }: Location): string =>
  shorten(`${resourcePrefix(target)}${region}`, 64)

export const trustPolicy = JSON.stringify({
  Version: "2012-10-17",
  Statement: [
    {
      Effect: "Allow",
      Principal: { Service: ["lambda.amazonaws.com", "scheduler.amazonaws.com"] },
      Action: "sts:AssumeRole",
    },
  ],
})

export interface RoleNeeds {
  deadLetterArns: readonly string[]
  /** Whether the project has topics or queues of its own. */
  topics: boolean
  queues: boolean
  /** Queues made elsewhere that functions work through. */
  queueArns: readonly string[]
}

/** The least that is needed: durable state, logs, calling each other, and the project's topics and queues. */
export function rolePolicy(target: Target, location: Location, needs: RoleNeeds): string {
  const { partition, region, account } = location
  const prefix = resourcePrefix(target)
  const functions = functionArn(location, `${prefix}*`)
  const allow = (Action: string[], Resource: string | readonly string[]) => ({ Effect: "Allow", Action, Resource })
  const receive = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      allow(
        ["lambda:CheckpointDurableExecution", "lambda:GetDurableExecutionState", "lambda:InvokeFunction"],
        [functions, `${functions}:*`],
      ),
      allow(
        ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"],
        `arn:${partition}:logs:${region}:${account}:log-group:/aws/lambda/${prefix}*`,
      ),
      ...(needs.deadLetterArns.length > 0 ? [allow(["sqs:SendMessage", "sns:Publish"], needs.deadLetterArns)] : []),
      ...(needs.topics ? [allow(["sns:Publish"], `arn:${partition}:sns:${region}:${account}:${prefix}*`)] : []),
      ...(needs.queues
        ? [
            allow(
              [...receive, "sqs:SendMessage", "sqs:GetQueueUrl", "sqs:ChangeMessageVisibility"],
              `arn:${partition}:sqs:${region}:${account}:${prefix}*`,
            ),
          ]
        : []),
      ...(needs.queueArns.length > 0 ? [allow(receive, needs.queueArns)] : []),
    ],
  })
}

export const vpcPolicyArn = ({ partition }: Location): string =>
  `arn:${partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole`
