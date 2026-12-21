import {
  CreateTopicCommand,
  DeleteTopicCommand,
  ListSubscriptionsCommand,
  ListTagsForResourceCommand,
  ListTopicsCommand,
  SubscribeCommand,
  UnsubscribeCommand,
} from "@aws-sdk/client-sns"
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  ListQueuesCommand,
  ListQueueTagsCommand,
  type QueueAttributeName,
  SetQueueAttributesCommand,
} from "@aws-sdk/client-sqs"
import { type AnyQueue, type AnyTopic, PortaskError } from "portask"
import { resolveRetry } from "portask/adapter"
import { deadLetterName, queueName, resourcePrefix, topicName } from "../naming.ts"
import type { Cloud, ExistingMapping } from "./cloud.ts"
import { type DesiredFunction, isOurs, tagsFor } from "./desired.ts"
import { allPages, ifAllowed, mapLimit, orMissing, type Part, type Step, sameJson } from "./steps.ts"

const PRINCIPAL = "sns.amazonaws.com"
const DAY_S = 86_400
/** The longest that SQS keeps a message. */
const RETENTION_S = 14 * DAY_S
/** What AWS recommends, so that a slow batch isn't delivered twice. */
const VISIBILITY_FACTOR = 6
const MAX_VISIBILITY_S = 43_200
/** SQS doesn't let a name be used again for a minute. */
const REUSE_WAIT_MS = 75_000

export interface DesiredSubscription {
  desired: DesiredFunction
  topicArn: string
  isNew: boolean
}

/** Topics of the project, and the functions that listen to those or to others. */
export async function planTopics(
  cloud: Cloud,
  topics: readonly AnyTopic[],
  subscriptions: readonly DesiredSubscription[],
): Promise<Part> {
  const client = cloud.clients.sns
  const { target } = cloud
  const prefix = cloud.arn("sns", resourcePrefix(target))
  const names = topics.map(({ id }) => topicName(target, id))
  const existing = await ifAllowed(
    topics.length + subscriptions.length > 0,
    async () => {
      const [arns, subscribed] = await Promise.all([
        allPages(async (NextToken) => {
          const page = await client.send(new ListTopicsCommand({ ...(NextToken && { NextToken }) }))
          return { items: page.Topics?.map(({ TopicArn }) => TopicArn!), next: page.NextToken }
        }),
        allPages(async (NextToken) => {
          const page = await client.send(new ListSubscriptionsCommand({ ...(NextToken && { NextToken }) }))
          return { items: page.Subscriptions, next: page.NextToken }
        }),
      ])
      const topics = await mapLimit(
        arns.filter((arn) => arn.startsWith(prefix)),
        async (ResourceArn) => {
          const answer = await orMissing(client.send(new ListTagsForResourceCommand({ ResourceArn })))
          return { name: ResourceArn.split(":")[5]!, arn: ResourceArn, ours: isOurs(tagsOf(answer?.Tags), target) }
        },
      )
      const ours = cloud.functionArn(resourcePrefix(target))
      return {
        topics,
        subscriptions: subscribed.filter(
          ({ Protocol, Endpoint }) => Protocol === "lambda" && Endpoint?.startsWith(ours),
        ),
      }
    },
    { topics: [], subscriptions: [] },
  )

  const resources = names.map((name): Step => {
    const current = existing.topics.find((topic) => topic.name === name)
    if (current && !current.ours) throw foreign("SNS topic", name)
    if (current) return { change: { action: "keep", kind: "topic", name } }
    const Tags = Object.entries(tagsFor(target)).map(([Key, Value]) => ({ Key, Value }))
    return {
      change: { action: "create", kind: "topic", name },
      run: async () => void (await client.send(new CreateTopicCommand({ Name: name, Tags }))),
    }
  })

  const wanted = subscriptions.map(({ desired, topicArn, isNew }) => {
    const endpoint = cloud.aliasArn(desired.name)
    const [, , , region, , topic] = topicArn.split(":")
    if (region !== cloud.location.region) {
      throw new PortaskError(
        `Function "${desired.id}" listens to a topic in ${region}, but it is deployed to ${cloud.location.region}. Both have to be in the same region.`,
      )
    }
    const change = { kind: "subscription" as const, name: `${topic} to ${desired.id}` }
    const current = existing.subscriptions.find((item) => item.TopicArn === topicArn && item.Endpoint === endpoint)
    const step: Step =
      current && !isNew
        ? { change: { ...change, action: "keep" } }
        : {
            change: { ...change, action: current ? "update" : "create" },
            async run() {
              await cloud.permit(desired.name, PRINCIPAL, topicArn)
              await client.send(new SubscribeCommand({ TopicArn: topicArn, Protocol: "lambda", Endpoint: endpoint }))
            },
          }
    return { topicArn, endpoint, step }
  })

  return {
    resources,
    connections: wanted.map(({ step }) => step),
    disconnections: existing.subscriptions
      .filter((item) => !wanted.some((want) => want.topicArn === item.TopicArn && want.endpoint === item.Endpoint))
      .map(({ TopicArn, Endpoint, SubscriptionArn }) => {
        const functionName = Endpoint!.split(":")[6]!
        const name = `${TopicArn!.split(":")[5]} to ${functionName.slice(resourcePrefix(target).length)}`
        return {
          change: { action: "delete", kind: "subscription", name },
          async run() {
            await orMissing(client.send(new UnsubscribeCommand({ SubscriptionArn: SubscriptionArn! })))
            await cloud.revoke(functionName, PRINCIPAL, TopicArn!)
          },
        }
      }),
    leftovers: existing.topics
      .filter(({ name, ours }) => ours && !names.includes(name))
      .map(({ name, arn }) => ({
        change: { action: "delete", kind: "topic", name },
        run: async () => void (await client.send(new DeleteTopicCommand({ TopicArn: arn }))),
      })),
  }
}

export interface DesiredQueueFunction {
  desired: DesiredFunction
  fn: AnyQueue
}

export interface DesiredMapping {
  desired: DesiredFunction
  queueArn: string
  batchSize: number
  concurrency?: number
}

/** Queues of the project, and the functions that work through those or through others. */
export async function planQueues(
  cloud: Cloud,
  queues: readonly DesiredQueueFunction[],
  others: readonly DesiredMapping[],
  /** Names of every function in the project. */
  functions: ReadonlySet<string>,
  prune: boolean,
): Promise<Part> {
  const { target } = cloud
  const client = cloud.clients.sqs
  const wanted = queues.map(({ desired, fn }) => {
    const name = queueName(target, fn.id)
    const attributes = {
      VisibilityTimeout: String(Math.min(desired.timeout * VISIBILITY_FACTOR, MAX_VISIBILITY_S)),
      MessageRetentionPeriod: String(RETENTION_S),
      RedrivePolicy: JSON.stringify({
        deadLetterTargetArn: cloud.arn("sqs", deadLetterName(name)),
        maxReceiveCount: resolveRetry(fn.retry).maxAttempts,
      }),
    }
    return { id: fn.id, name, dead: deadLetterName(name), attributes }
  })
  for (const { id, name } of wanted) {
    const other = wanted.find(({ dead }) => dead === name)
    if (other) {
      throw new PortaskError(
        `Queue "${id}" would have the same name as the dead letter queue of "${other.id}". Rename one of them.`,
      )
    }
  }

  const needed = queues.length + others.length > 0
  const [existing, mappings] = await Promise.all([
    ifAllowed(queues.length > 0, () => readQueues(cloud), []),
    ifAllowed(needed, () => cloud.listMappings(), []),
  ])
  const find = (name: string) => {
    const queue = existing.find((queue) => queue.name === name)
    if (queue && !queue.ours) throw foreign("SQS queue", name)
    return queue
  }

  const create = async (QueueName: string, Attributes: Record<string, string>) => {
    for (let waited = 0; ; waited += 5_000) {
      try {
        await client.send(new CreateQueueCommand({ QueueName, Attributes, tags: tagsFor(target) }))
        return
      } catch (error) {
        const { name } = error as Error
        if (!/QueueDeletedRecently/.test(name) || waited >= REUSE_WAIT_MS) throw error
        await cloud.pause(5_000)
      }
    }
  }
  const resources = wanted.map(({ name, dead, attributes }): Step => {
    const [current, currentDead] = [find(name), find(dead)]
    const same = current && isDeepSame(current.attributes, attributes)
    const change = { kind: "queue" as const, name }
    if (same && currentDead) return { change: { ...change, action: "keep" } }
    return {
      change: { ...change, action: current ? "update" : "create" },
      async run() {
        if (!currentDead) await create(dead, { MessageRetentionPeriod: String(RETENTION_S) })
        if (!current) return create(name, attributes)
        await client.send(new SetQueueAttributesCommand({ QueueUrl: current.url, Attributes: attributes }))
      },
    }
  })

  const links: DesiredMapping[] = [
    ...queues.map(({ desired, fn }) => ({
      desired,
      queueArn: cloud.arn("sqs", queueName(target, fn.id)),
      batchSize: fn.batchSize,
      ...(fn.concurrency !== undefined && { concurrency: fn.concurrency }),
    })),
    ...others,
  ]
  const isLink = ({ functionArn, queueArn }: ExistingMapping, link: DesiredMapping) =>
    queueArn === link.queueArn && functionArn === cloud.aliasArn(link.desired.name)
  const connections = links.map((link): Step => {
    const current = mappings.find((mapping) => isLink(mapping, link))
    const change = { kind: "queue trigger" as const, name: link.queueArn.split(":")[5]!, note: link.desired.id }
    if (current?.batchSize === link.batchSize && current.concurrency === link.concurrency) {
      return { change: { ...change, action: "keep" } }
    }
    return {
      change: { ...change, action: current ? "update" : "create" },
      run: () => cloud.putMapping(link, current?.id),
    }
  })
  const ownQueues = cloud.arn("sqs", resourcePrefix(target))
  return {
    resources,
    connections,
    disconnections: mappings
      .filter((mapping) => !links.some((link) => isLink(mapping, link)))
      // A function that left the project still works off its queue until both are pruned.
      .filter(({ functionArn, queueArn }) => {
        return prune || functions.has(functionArn.split(":")[6]!) || !queueArn.startsWith(ownQueues)
      })
      .map(({ id, queueArn }) => ({
        change: { action: "delete", kind: "queue trigger", name: queueArn.split(":")[5]! },
        run: () => cloud.deleteMapping(id),
      })),
    leftovers: existing
      .filter(({ name, ours }) => ours && !wanted.some((queue) => queue.name === name || queue.dead === name))
      .map(({ name, url }) => ({
        change: { action: "delete", kind: "queue", name, note: "with the messages in it" },
        run: async () => void (await orMissing(client.send(new DeleteQueueCommand({ QueueUrl: url })))),
      })),
  }
}

interface ExistingQueue {
  name: string
  url: string
  attributes: Partial<Record<QueueAttributeName, string>>
  ours: boolean
}

async function readQueues({ clients: { sqs }, target }: Cloud): Promise<ExistingQueue[]> {
  const urls = await allPages(async (NextToken) => {
    const QueueNamePrefix = resourcePrefix(target)
    const page = await sqs.send(
      new ListQueuesCommand({ QueueNamePrefix, MaxResults: 1_000, ...(NextToken && { NextToken }) }),
    )
    return { items: page.QueueUrls, next: page.NextToken }
  })
  const found = await mapLimit(urls, async (QueueUrl) => {
    const [attributes, tags] = await Promise.all([
      orMissing(sqs.send(new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ["All"] }))),
      orMissing(sqs.send(new ListQueueTagsCommand({ QueueUrl }))),
    ])
    // Deleted queues are listed for up to a minute.
    if (!attributes) return []
    const name = QueueUrl.split("/").at(-1)!
    return [{ name, url: QueueUrl, attributes: attributes.Attributes ?? {}, ours: isOurs(tags?.Tags ?? {}, target) }]
  })
  return found.flat()
}

/** Whether a queue has these attributes. SQS writes the redrive policy in its own way. */
function isDeepSame(actual: Partial<Record<QueueAttributeName, string>>, wanted: Record<string, string>): boolean {
  return Object.entries(wanted).every(([name, value]) => {
    const current = actual[name as QueueAttributeName]
    return name === "RedrivePolicy" ? sameJson(current?.replace(/"(\d+)"/, "$1"), value) : current === value
  })
}

const tagsOf = (tags: { Key?: string | undefined; Value?: string | undefined }[] | undefined): Record<string, string> =>
  Object.fromEntries((tags ?? []).map(({ Key, Value }) => [Key!, Value!]))

const foreign = (what: string, name: string) =>
  new PortaskError(
    `An ${what} named ${name} exists but was not made by portask. Rename yours in the project, or remove that one.`,
  )
