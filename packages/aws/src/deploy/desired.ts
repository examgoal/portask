import { type AnyTask, PortaskError } from "portask"
import { ALIAS, functionName, hash, resourcePrefix, shorten, type Target } from "../naming.ts"
import type { AwsOptions } from "../options.ts"
import type { Bundle } from "./bundle.ts"
import { toAwsCron } from "./cron.ts"

export const RUNTIME = "nodejs24.x"

/** Where a deploy goes, as reported by AWS. */
export interface Location {
  account: string
  region: string
  /** `aws`, or `aws-cn` and `aws-us-gov` for the separate partitions. */
  partition: string
}

export interface DesiredFunction {
  name: string
  taskId: string
  /** `undefined` means the role portask manages. */
  role: string | undefined
  policies: string[]
  memory: number
  timeout: number
  architecture: "arm64" | "x86_64"
  retentionDays: number
  executionTimeout: number
  environment: Record<string, string>
  vpc: { subnetIds: string[]; securityGroupIds: string[] } | undefined
  /** Changes whenever the code or a setting does. Stored on the function to spot changes. */
  fingerprint: string
}

export interface DesiredSchedule {
  name: string
  taskId: string
  expression: string
  timezone: string
}

export function describeFunction(
  task: AnyTask,
  bundle: Bundle,
  target: Target,
  shared: AwsOptions | undefined,
  environment: Record<string, string>,
): DesiredFunction {
  const own = task.platform.aws
  const options: AwsOptions = { ...shared, ...own }
  const { memory = 512, timeout = 300, architecture = "arm64", retentionDays = 14 } = options
  const check = (name: string, value: number, min: number, max: number) => {
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new PortaskError(
        `platform.aws.${name} of task "${task.id}" must be a whole number from ${min} to ${max}, got ${value}`,
      )
    }
  }
  check("memory", memory, 128, 10_240)
  check("timeout", timeout, 1, 900)
  check("retentionDays", retentionDays, 1, 90)
  const settings = {
    name: functionName(target, task.id),
    taskId: task.id,
    role: options.role,
    policies: [...new Set([...(shared?.policies ?? []), ...(own?.policies ?? [])])].sort(),
    memory,
    timeout,
    architecture,
    retentionDays,
    executionTimeout: Math.ceil(task.maxDurationMs / 1_000),
    environment: {
      // Reads the bundle's source map, so stack traces point at your code.
      NODE_OPTIONS: "--enable-source-maps",
      ...environment,
      ...shared?.environment,
      ...own?.environment,
    },
    vpc: options.vpc,
  }
  const fingerprint = hash(JSON.stringify([RUNTIME, bundle.hash, settings])).slice(0, 32)
  return { ...settings, fingerprint }
}

export function describeSchedule(task: AnyTask): DesiredSchedule | undefined {
  if (!task.schedule) return undefined
  const { cron, timezone } = task.schedule
  return { name: task.id, taskId: task.id, expression: toAwsCron(cron), timezone }
}

export const tagsFor = ({ app, stage }: Target): Record<string, string> => ({
  "portask:app": app,
  "portask:stage": stage,
})

export const scheduleGroup = ({ app, stage }: Target): string => `${app}_${stage}`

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

/** The least that tasks need: their own durable state, their own logs, and calling each other. */
export function rolePolicy(target: Target, location: Location): string {
  const { partition, region, account } = location
  const functions = functionArn(location, `${resourcePrefix(target)}*`)
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: ["lambda:CheckpointDurableExecution", "lambda:GetDurableExecutionState", "lambda:InvokeFunction"],
        Resource: [functions, `${functions}:*`],
      },
      {
        Effect: "Allow",
        Action: ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"],
        Resource: `arn:${partition}:logs:${region}:${account}:log-group:/aws/lambda/${resourcePrefix(target)}*`,
      },
    ],
  })
}

export const vpcPolicyArn = ({ partition }: Location): string =>
  `arn:${partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole`
