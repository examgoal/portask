/** Settings for a task's Lambda function. */
export interface AwsOptions {
  /** Memory in MB. CPU grows with it. Default `512`. */
  memory?: number
  /**
   * Longest single invocation in seconds, up to `900`. Waits don't count, so this only has to cover
   * the longest stretch of steps. Default `300`.
   */
  timeout?: number
  /** Default `"arm64"`. */
  architecture?: "arm64" | "x86_64"
  /** How long finished runs can be looked up and idempotency keys are remembered, 1 to 90. Default `14`. */
  retentionDays?: number
  /** Environment variables for this task, on top of the config's `env`. */
  environment?: Record<string, string>
  vpc?: { subnetIds: string[]; securityGroupIds: string[] }
  /** ARN of an execution role to use instead of the one portask creates. */
  role?: string
  /** ARNs of managed policies to attach to the role portask creates, such as access to your database. */
  policies?: string[]
}

declare module "portask" {
  interface PlatformOptions {
    aws?: AwsOptions
  }
}
