import type { Trigger } from "portask"

/** Where the events of a trigger come from. Read by the deployer. */
export type AwsSource =
  | { readonly kind: "rule"; readonly bus: string; readonly pattern: Record<string, unknown>; readonly bucket?: string }
  | { readonly kind: "topic"; readonly arn: string }
  | { readonly kind: "queue"; readonly arn: string; readonly batchSize: number }

export interface AwsTrigger<Event = unknown> extends Trigger<Event> {
  readonly platform: "aws"
  readonly source: AwsSource
}

export interface S3ObjectEvent {
  type: "created" | "deleted"
  bucket: string
  key: string
  /** In bytes. Only known for created objects. */
  size?: number
  etag?: string
  versionId?: string
  time: Date
}

/**
 * Runs when an object in a bucket is created or deleted. The bucket has to send its events to
 * EventBridge, which is a setting of the bucket.
 *
 * @example
 * export const thumbnail = fn({
 *   id: "thumbnail",
 *   on: s3({ bucket: "photos", prefix: "uploads/" }),
 *   run: async ({ bucket, key }) => makeThumbnail(bucket, key),
 * })
 */
export function s3(options: {
  bucket: string
  /** Default `"created"`. Overwriting an object counts as creating it. */
  when?: "created" | "deleted"
  /** Only objects whose key starts with this. */
  prefix?: string
  /** Only objects whose key ends with this, such as `".jpg"`. */
  suffix?: string
}): AwsTrigger<S3ObjectEvent> {
  const { bucket, when = "created", prefix, suffix } = options
  const literal = (text: string) => text.replace(/[\\*]/g, "\\$&")
  const key =
    prefix && suffix
      ? { wildcard: `${literal(prefix)}*${literal(suffix)}` }
      : prefix
        ? { prefix }
        : suffix && { suffix }
  return {
    platform: "aws",
    type: "s3",
    source: {
      kind: "rule",
      bus: "default",
      bucket,
      pattern: {
        source: ["aws.s3"],
        "detail-type": [when === "created" ? "Object Created" : "Object Deleted"],
        detail: { bucket: { name: [bucket] }, ...(key && { object: { key: [key] } }) },
      },
    },
    read: ({ time, detail }: EventBridgeEvent<{ bucket: { name: string }; object: Record<string, any> }>) => {
      const { key, size, etag, "version-id": versionId } = detail.object
      return [
        {
          type: when,
          bucket: detail.bucket.name,
          key,
          ...(size !== undefined && { size }),
          ...(etag !== undefined && { etag }),
          ...(versionId !== undefined && { versionId }),
          time: new Date(time),
        },
      ]
    },
  }
}

export interface EventBridgeEvent<Detail = unknown> {
  id: string
  source: string
  "detail-type": string
  detail: Detail
  /** ISO time. */
  time: string
  account: string
  region: string
  resources: string[]
}

/**
 * Runs for the events of an EventBridge bus that match a pattern: those of AWS services, of
 * partners, or your own. Give the type of `detail` as the type argument. It isn't checked.
 *
 * @example
 * on: eventBridge<{ state: string }>({
 *   pattern: { source: ["aws.ec2"], "detail-type": ["EC2 Instance State-change Notification"] },
 * })
 */
export function eventBridge<Detail = unknown>(options: {
  /** An EventBridge event pattern. */
  pattern: Record<string, unknown>
  /** Name of the event bus. Default `"default"`, which has the events of AWS services. */
  bus?: string
}): AwsTrigger<EventBridgeEvent<Detail>> {
  const { pattern, bus = "default" } = options
  if (Object.keys(pattern).length === 0) throw new TypeError("eventBridge needs a pattern that isn't empty")
  return {
    platform: "aws",
    type: "eventbridge",
    source: { kind: "rule", bus, pattern },
    read: (event: EventBridgeEvent<Detail>) => [event],
  }
}

export interface SnsMessage {
  messageId: string
  message: string
  subject?: string
  attributes: Record<string, string>
  time: Date
}

/** Runs for every message of an SNS topic that portask doesn't manage. For your own, use `topic` and `subscribe`. */
export function sns(options: { topicArn: string }): AwsTrigger<SnsMessage> {
  return {
    platform: "aws",
    type: "sns",
    source: { kind: "topic", arn: checkArn(options.topicArn, "sns", "topicArn") },
    read: ({ Records }: { Records: { Sns: Record<string, any> }[] }) =>
      Records.map(({ Sns: { MessageId, Message, Subject, MessageAttributes, Timestamp } }) => ({
        messageId: MessageId,
        message: Message,
        ...(Subject && { subject: Subject }),
        attributes: Object.fromEntries(
          Object.entries<{ Value: string }>(MessageAttributes ?? {}).map(([name, { Value }]) => [name, Value]),
        ),
        time: new Date(Timestamp),
      })),
  }
}

export interface SqsMessage {
  messageId: string
  body: string
  attributes: Record<string, string>
  /** How often the message was delivered, this time included. */
  attempt: number
}

/**
 * Works through an SQS queue that portask doesn't manage. A message whose call throws is delivered
 * again, as the queue's own settings say. For your own queues, use `queue`.
 */
export function sqs(options: {
  queueArn: string
  /** How many messages one invocation gets at most, 1 to 10. They are handled one by one. Default `10`. */
  batchSize?: number
}): AwsTrigger<SqsMessage> {
  const { queueArn, batchSize = 10 } = options
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 10) {
    throw new TypeError(`batchSize must be a whole number from 1 to 10, got ${batchSize}`)
  }
  return {
    platform: "aws",
    type: "sqs",
    source: { kind: "queue", arn: checkArn(queueArn, "sqs", "queueArn"), batchSize },
    read: ({ Records }: { Records: Record<string, any>[] }) =>
      Records.map(({ messageId, body, attributes, messageAttributes }) => ({
        messageId,
        body,
        attributes: Object.fromEntries(
          Object.entries<{ stringValue?: string }>(messageAttributes ?? {}).flatMap(([name, { stringValue }]) =>
            stringValue === undefined ? [] : [[name, stringValue]],
          ),
        ),
        attempt: Number(attributes?.ApproximateReceiveCount ?? 1),
      })),
  }
}

function checkArn(arn: string, service: string, option: string): string {
  if (!new RegExp(`^arn:[^:]+:${service}:[^:]+:\\d+:[^:]+$`).test(arn)) {
    throw new TypeError(
      `${option} must be an ARN such as "arn:aws:${service}:eu-west-1:123456789012:name", got "${arn}"`,
    )
  }
  return arn
}

/** The source of a trigger made in this file. */
export const sourceOf = (trigger: Trigger<any>): AwsSource | undefined =>
  trigger.platform === "aws" ? (trigger as AwsTrigger).source : undefined
