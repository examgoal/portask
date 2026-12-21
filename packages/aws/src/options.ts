/** Settings for the Lambda function of a task or function. */
export interface AwsOptions {
  /** Memory in MB. CPU grows with it. Default `512`. */
  memory?: number
  /**
   * Longest single invocation in seconds, up to `900`. Waits don't count, so this only has to cover
   * the longest stretch of steps of a task. Default `300` for tasks, `60` for functions and `30`, which
   * is also the most, for `http`.
   */
  timeout?: number
  /** Default `"arm64"`. */
  architecture?: "arm64" | "x86_64"
  /** Only for tasks. How long finished runs can be looked up and idempotency keys are remembered, 1 to 90. Default `14`. */
  retentionDays?: number
  /**
   * How long CloudWatch keeps the logs, in days: `1`, `3`, `5`, `7`, `14`, `30`, `60`, `90`, `120`,
   * `150`, `180`, `365` or more. Default `30`. `false` leaves the log group's own setting alone.
   */
  logRetentionDays?: number | false
  /**
   * ARN of an SQS queue or SNS topic that gets the payload of runs and events that failed or that AWS
   * could not start. With a schedule it has to be a queue. A `queue` keeps its failed messages by itself.
   */
  deadLetterArn?: string
  /** Environment variables, on top of the config's `env`. */
  environment?: Record<string, string>
  vpc?: { subnetIds: string[]; securityGroupIds: string[] }
  /**
   * ARN of an execution role to use instead of the one portask creates. It has to trust
   * `lambda.amazonaws.com`, and `scheduler.amazonaws.com` too if there is a schedule.
   */
  role?: string
  /** ARNs of managed policies to attach to the role portask creates, such as access to your database. */
  policies?: string[]
}

declare module "portask" {
  interface PlatformOptions {
    aws?: AwsOptions
  }
}
