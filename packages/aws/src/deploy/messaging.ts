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
  GetQueueUrlCommand,
  ListQueuesCommand,
  ListQueueTagsCommand,
  type QueueAttributeName,
  SetQueueAttributesCommand,
  TagQueueCommand,
} from "@aws-sdk/client-sqs"
import { type AnyQueue, type AnyTopic, PortaskError } from "portask"
import { resolveRetry } from "portask/adapter"
import { deadLetterName, queueName, resourcePrefix, topicName } from "../naming.ts"
import { type Cloud, type ExistingFunction, type ExistingMapping, permissionId } from "./cloud.ts"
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
/** A deleted queue can look alive for a minute, so this tag says when it was deleted. */
const DELETED_TAG = "portask:deleted"
const DELETION_MS = 65_000
/** SQS counts a delivery that Lambda had no room for too. With fewer, some messages would never run. */
const MIN_RECEIVES = 5

export interface DesiredSubscription {
  desired: DesiredFunction
  topicArn: string
}

/** Topics of the project, and the functions that listen to those or to others. */
export async function planTopics(
  cloud: Cloud,
  topics: readonly AnyTopic[],
  subscriptions: readonly DesiredSubscription[],
  deployed: ReadonlyMap<string, ExistingFunction>,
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

  const isAllowed = (name: string, topicArn: string) =>
    deployed.get(name)?.permissions.has(permissionId(PRINCIPAL, topicArn)) ?? false
  /** Subscriptions have no tags. Those made by a deploy came with a permission that has our name. */
  const isManaged = (name: string, topicArn: string) =>
    deployed.has(name) ? isAllowed(name, topicArn) : topicArn.startsWith(prefix)

  const wanted = subscriptions.map(({ desired, topicArn }) => {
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
      current && isAllowed(desired.name, topicArn)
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
      .filter(({ TopicArn, Endpoint }) => isManaged(Endpoint!.split(":")[6]!, TopicArn!))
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
  deployed: ReadonlyMap<string, ExistingFunction>,
  prune: boolean,
): Promise<Part> {
  const { target } = cloud
  const client = cloud.clients.sqs
  const wanted = queues.map(({ desired, fn }) => {
    const name = queueName(target, fn.id)
    const { maxAttempts } = resolveRetry(fn.retry)
    const attributes = {
      VisibilityTimeout: String(Math.min(desired.timeout * VISIBILITY_FACTOR, MAX_VISIBILITY_S)),
      MessageRetentionPeriod: String(RETENTION_S),
      RedrivePolicy: JSON.stringify({
        deadLetterTargetArn: cloud.arn("sqs", deadLetterName(name)),
        maxReceiveCount: maxAttempts === 1 ? 1 : Math.max(maxAttempts, MIN_RECEIVES),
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
  // A queue has the name of its function, so these are the ones that could be there.
  const leaving = [...deployed.values()].filter(({ name, durable }) => !durable && !functions.has(name))
  const names = [
    ...wanted.flatMap(({ name, dead }) => [name, dead]),
    ...leaving.flatMap(({ name }) => [name, deadLetterName(name)]),
  ]
  const [found, mappings] = await Promise.all([
    ifAllowed(queues.length > 0, () => readQueues(cloud, names), []),
    ifAllowed(needed, () => cloud.listMappings(), []),
    mapLimit(others, (link) => checkVisibility(cloud, link)),
  ])
  const isGoing = ({ deletedAt }: ExistingQueue) => Date.now() - deletedAt < DELETION_MS
  const existing = found.filter((queue) => !isGoing(queue))
  const going = found.filter(isGoing)
  const find = (name: string) => {
    const queue = existing.find((queue) => queue.name === name)
    if (queue && !queue.ours) throw foreign("SQS queue", name)
    return queue
  }

  /** SQS takes a moment to make a queue, and a minute to delete one. */
  const isEarly = ({ name, message }: Error, waited: number) =>
    waited < REUSE_WAIT_MS && (/QueueDeletedRecently/.test(name) || /dead letter target does not exist/i.test(message))
  const create = async (QueueName: string, Attributes: Record<string, string>) => {
    const old = going.find(({ name }) => name === QueueName)
    if (old && isGoing(old)) await cloud.pause(old.deletedAt + DELETION_MS - Date.now())
    await cloud.retryWhile(isEarly, () =>
      client.send(new CreateQueueCommand({ QueueName, Attributes, tags: tagsFor(target) })),
    )
  }
  const settings = wanted.map(({ name, dead, attributes }) => {
    const [current, currentDead] = [find(name), find(dead)]
    const same = current && isDeepSame(current.attributes, attributes)
    const change = { kind: "queue" as const, name }
    // The version that is live until then may need the longer time.
    const isShorter = Number(current?.attributes.VisibilityTimeout) > Number(attributes.VisibilityTimeout)
    const step: Step =
      same && currentDead
        ? { change: { ...change, action: "keep" } }
        : {
            change: { ...change, action: current ? "update" : "create" },
            async run() {
              if (!currentDead) await create(dead, { MessageRetentionPeriod: String(RETENTION_S) })
              if (!current) return create(name, attributes)
              const update = new SetQueueAttributesCommand({ QueueUrl: current.url, Attributes: attributes })
              await cloud.retryWhile(isEarly, () => client.send(update))
            },
          }
    return { step, isShorter }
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
    resources: settings.flatMap(({ step, isShorter }) => (isShorter ? [] : [step])),
    connections: [...settings.flatMap(({ step, isShorter }) => (isShorter ? [step] : [])), ...connections],
    disconnections: mappings
      .filter((mapping) => mapping.ours && !links.some((link) => isLink(mapping, link)))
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
        async run() {
          const Tags = { [DELETED_TAG]: String(Date.now()) }
          await orMissing(client.send(new TagQueueCommand({ QueueUrl: url, Tags })))
          await orMissing(client.send(new DeleteQueueCommand({ QueueUrl: url })))
        },
      })),
  }
}

interface ExistingQueue {
  name: string
  url: string
  attributes: Partial<Record<QueueAttributeName, string>>
  ours: boolean
  /** When a deploy deleted it. `0` if none did. */
  deletedAt: number
}

/** Finds the queues with our prefix. SQS lists new ones only after minutes, so `names` are looked up too. */
async function readQueues({ clients: { sqs }, target }: Cloud, names: readonly string[]): Promise<ExistingQueue[]> {
  const listed = await allPages(async (NextToken) => {
    const QueueNamePrefix = resourcePrefix(target)
    const page = await sqs.send(
      new ListQueuesCommand({ QueueNamePrefix, MaxResults: 1_000, ...(NextToken && { NextToken }) }),
    )
    return { items: page.QueueUrls, next: page.NextToken }
  })
  const known = new Set(listed.map((url) => url.split("/").at(-1)))
  const unlisted = await mapLimit(
    names.filter((name) => !known.has(name)),
    async (QueueName) => (await orMissing(sqs.send(new GetQueueUrlCommand({ QueueName }))))?.QueueUrl ?? [],
  )
  const found = await mapLimit([...listed, ...unlisted.flat()], async (QueueUrl) => {
    const [attributes, tags] = await Promise.all([
      orMissing(sqs.send(new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ["All"] }))),
      orMissing(sqs.send(new ListQueueTagsCommand({ QueueUrl }))),
    ])
    // Deleted queues are listed for up to a minute.
    if (!attributes) return []
    const Tags = tags?.Tags ?? {}
    return [
      {
        name: QueueUrl.split("/").at(-1)!,
        url: QueueUrl,
        attributes: attributes.Attributes ?? {},
        ours: isOurs(Tags, target),
        deletedAt: Number(Tags[DELETED_TAG] ?? 0),
      },
    ]
  })
  return found.flat()
}

/** Lambda refuses a queue that hides its messages for less time than the function may run. */
async function checkVisibility(cloud: Cloud, { desired, queueArn }: DesiredMapping): Promise<void> {
  const { sqs } = cloud.clients
  const [, , , region, account, name] = queueArn.split(":")
  const what = `Function "${desired.id}" works through the SQS queue ${name}`
  if (region !== cloud.location.region) {
    throw new PortaskError(
      `${what} in ${region}, but it is deployed to ${cloud.location.region}. Both have to be in the same region.`,
    )
  }
  const read = async (): Promise<Record<string, string> | undefined> => {
    const at = await sqs.send(new GetQueueUrlCommand({ QueueName: name!, QueueOwnerAWSAccountId: account! }))
    const AttributeNames = ["VisibilityTimeout" as const]
    return (await sqs.send(new GetQueueAttributesCommand({ QueueUrl: at.QueueUrl!, AttributeNames }))).Attributes
  }
  // Without access, which a deploy doesn't need, Lambda does the checking.
  const attributes = await ifAllowed<Record<string, string> | "hidden" | undefined>(
    false,
    () => orMissing(read()),
    "hidden",
  )
  if (attributes === "hidden") return
  if (!attributes) {
    // For a queue of another account, this can also mean that it may not be seen.
    if (account !== cloud.location.account) return
    throw new PortaskError(`${what}, which doesn't exist`)
  }
  const visibility = Number(attributes.VisibilityTimeout)
  if (desired.timeout <= visibility) return
  throw new PortaskError(
    `${what}, whose visibility timeout is ${visibility} seconds, but may take ${desired.timeout}. ` +
      `Set the queue's to at least ${desired.timeout}, better ${desired.timeout * VISIBILITY_FACTOR}, ` +
      `or the function's platform.aws.timeout to at most ${visibility}.`,
  )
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
