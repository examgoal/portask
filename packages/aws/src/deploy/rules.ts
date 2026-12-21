import {
  DeleteRuleCommand,
  ListEventBusesCommand,
  ListRulesCommand,
  ListTagsForResourceCommand,
  ListTargetsByRuleCommand,
  PutRuleCommand,
  PutTargetsCommand,
  RemoveTargetsCommand,
} from "@aws-sdk/client-eventbridge"
import { PortaskError } from "portask"
import { resourcePrefix } from "../naming.ts"
import { type Cloud, type ExistingFunction, permissionId } from "./cloud.ts"
import { type DesiredFunction, isOurs, tagsFor } from "./desired.ts"
import { allPages, ifAllowed, mapLimit, orMissing, type Part, type Step, sameJson } from "./steps.ts"

const PRINCIPAL = "events.amazonaws.com"
const TARGET_ID = "portask"

export interface DesiredRule {
  desired: DesiredFunction
  bus: string
  pattern: Record<string, unknown>
  /** For S3, the bucket that has to send its events. */
  bucket?: string
}

interface ExistingRule {
  name: string
  bus: string
  pattern: string | undefined
  targetArn: string | undefined
  ours: boolean
}

/** Rules that start functions for events of S3, of other AWS services or of an event bus. */
export async function planRules(
  cloud: Cloud,
  wanted: readonly DesiredRule[],
  deployed: ReadonlyMap<string, ExistingFunction>,
): Promise<Part> {
  const client = cloud.clients.events
  const existing = await ifAllowed(wanted.length > 0, () => readRules(cloud), [])
  // The rule has the name of its function, which is short enough and unique.
  const isSame = (rule: ExistingRule, { desired, bus }: DesiredRule) => rule.name === desired.name && rule.bus === bus
  const connections = wanted.map((rule): Step => {
    const { desired, bus, bucket } = rule
    const { name } = desired
    const current = existing.find((candidate) => isSame(candidate, rule))
    if (current && !current.ours) {
      throw new PortaskError(
        `An EventBridge rule named ${name} exists but was not made by portask. Rename function "${desired.id}", or remove that rule.`,
      )
    }
    const pattern = JSON.stringify(rule.pattern)
    const targetArn = cloud.aliasArn(name)
    const isAllowed = deployed.get(name)?.permissions.has(permissionId(PRINCIPAL, ruleArn(cloud, { name, bus })))
    const note = bucket ? `S3 bucket ${bucket}, which has to send its events to EventBridge` : `event bus ${bus}`
    const change = { kind: "rule" as const, name, note }
    if (sameJson(current?.pattern, pattern) && current?.targetArn === targetArn && isAllowed) {
      return { change: { ...change, action: "keep" } }
    }
    return {
      change: { ...change, action: current ? "update" : "create" },
      async run() {
        await cloud.permit(name, PRINCIPAL, ruleArn(cloud, { name, bus }))
        await client.send(
          new PutRuleCommand({
            Name: name,
            EventBusName: bus,
            EventPattern: pattern,
            State: "ENABLED",
            // Only a new rule can be given tags here.
            ...(!current && { Tags: Object.entries(tagsFor(cloud.target)).map(([Key, Value]) => ({ Key, Value })) }),
          }),
        )
        const { FailedEntries } = await client.send(
          new PutTargetsCommand({ Rule: name, EventBusName: bus, Targets: [{ Id: TARGET_ID, Arn: targetArn }] }),
        )
        const failed = FailedEntries?.[0]
        if (failed) throw new PortaskError(`EventBridge refused the function: ${failed.ErrorMessage}`)
      },
    }
  })
  return {
    resources: [],
    connections,
    disconnections: existing
      .filter((rule) => rule.ours && !wanted.some((want) => isSame(rule, want)))
      .map(({ name, bus }) => ({
        change: { action: "delete", kind: "rule", name, note: `event bus ${bus}` },
        async run() {
          const rule = { Rule: name, EventBusName: bus }
          await orMissing(client.send(new RemoveTargetsCommand({ ...rule, Ids: [TARGET_ID] })))
          await orMissing(client.send(new DeleteRuleCommand({ Name: name, EventBusName: bus })))
          await cloud.revoke(name, PRINCIPAL, ruleArn(cloud, { name, bus }))
        },
      })),
    leftovers: [],
  }
}

const ruleArn = (cloud: Cloud, { name, bus }: { name: string; bus: string }): string =>
  cloud.arn("events", `rule/${bus === "default" ? "" : `${bus}/`}${name}`)

/** Looks on every bus, because a function may have moved from one to another. */
async function readRules(cloud: Cloud): Promise<ExistingRule[]> {
  const client = cloud.clients.events
  const buses = await allPages(async (NextToken) => {
    const page = await client.send(new ListEventBusesCommand({ ...(NextToken && { NextToken }) }))
    return { items: page.EventBuses?.map(({ Name }) => Name!), next: page.NextToken }
  })
  const rules = await mapLimit(buses, (EventBusName) =>
    allPages(async (NextToken) => {
      const NamePrefix = resourcePrefix(cloud.target)
      const page = await client.send(
        new ListRulesCommand({ EventBusName, NamePrefix, ...(NextToken && { NextToken }) }),
      )
      return { items: page.Rules?.map((rule) => ({ ...rule, bus: EventBusName })), next: page.NextToken }
    }),
  )
  return mapLimit(rules.flat(), async ({ Name, Arn, EventPattern, bus }) => {
    const [tags, targets] = await Promise.all([
      client.send(new ListTagsForResourceCommand({ ResourceARN: Arn! })),
      client.send(new ListTargetsByRuleCommand({ Rule: Name!, EventBusName: bus })),
    ])
    return {
      name: Name!,
      bus,
      pattern: EventPattern,
      targetArn: targets.Targets?.find(({ Id }) => Id === TARGET_ID)?.Arn,
      ours: isOurs(Object.fromEntries((tags.Tags ?? []).map(({ Key, Value }) => [Key!, Value!])), cloud.target),
    }
  })
}
