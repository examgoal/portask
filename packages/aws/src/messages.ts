import type { SNSClient } from "@aws-sdk/client-sns"
import type { SQSClient } from "@aws-sdk/client-sqs"
import { NotFoundError } from "portask"
import type { ClientTransport } from "portask/adapter"
import { type Location, queueName, type Target, topicName } from "./naming.ts"

export interface MessengerOptions {
  target: Target
  region?: string
  /** Where the topics are. Asked for once, when something is published. */
  locate: () => Promise<Location>
  sns?: Pick<SNSClient, "send">
  sqs?: Pick<SQSClient, "send">
}

export interface Messenger extends Pick<ClientTransport, "publish" | "send"> {
  sqs(): Promise<Pick<SQSClient, "send">>
  queueUrl(name: string): Promise<string>
}

/** Publishes to topics and sends to queues. Loads the SDK for either on first use. */
export function createMessenger({ target, region, locate, ...clients }: MessengerOptions): Messenger {
  const config = region ? { region } : {}
  const sns = once(async () => clients.sns ?? new (await import("@aws-sdk/client-sns")).SNSClient(config))
  const sqs = once(async () => clients.sqs ?? new (await import("@aws-sdk/client-sqs")).SQSClient(config))
  const location = once(locate)
  const urls = new Map<string, string>()
  const place = `${target.app}/${target.stage}`

  const queueUrl = async (name: string): Promise<string> => {
    const known = urls.get(name)
    if (known) return known
    const { GetQueueUrlCommand } = await import("@aws-sdk/client-sqs")
    const { QueueUrl: url } = await (await sqs()).send(new GetQueueUrlCommand({ QueueName: name }))
    urls.set(name, url!)
    return url!
  }

  return {
    sqs,
    queueUrl,
    async publish({ topicId, message }) {
      const { PublishCommand } = await import("@aws-sdk/client-sns")
      const TopicArn = topicArn(await location(), topicName(target, topicId))
      await (await sns())
        .send(new PublishCommand({ TopicArn, Message: JSON.stringify(message) }))
        .catch(notFound(`Topic "${topicId}" is not deployed to ${place}`))
    },
    async send({ queueId, message, delaySeconds }) {
      const { SendMessageCommand } = await import("@aws-sdk/client-sqs")
      const missing = notFound(`Queue "${queueId}" is not deployed to ${place}`)
      const QueueUrl = (await queueUrl(queueName(target, queueId)).catch(missing)) as string
      await (await sqs())
        .send(
          new SendMessageCommand({
            QueueUrl,
            MessageBody: JSON.stringify(message),
            ...(delaySeconds !== undefined && { DelaySeconds: delaySeconds }),
          }),
        )
        .catch(missing)
    },
  }
}

export const topicArn = ({ partition, region, account }: Location, name: string): string =>
  `arn:${partition}:sns:${region}:${account}:${name}`

const notFound =
  (message: string) =>
  (error: unknown): never => {
    const { name } = error as Error
    if (["NotFoundException", "QueueDoesNotExist", "AWS.SimpleQueueService.NonExistentQueue"].includes(name)) {
      throw new NotFoundError(message, { cause: error })
    }
    throw error
  }

/** Remembers the result, but not a failure. */
function once<T>(run: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined
  return () => {
    result ??= run().catch((error) => {
      result = undefined
      throw error
    })
    return result
  }
}
