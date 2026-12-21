import type { Schema, SchemaInput, SchemaOutput } from "./schema.ts"

export const EVENT: unique symbol = Symbol.for("portask.event") as never

/** Something outside a task that it can wait for, such as an approval or a webhook. */
export interface EventDefinition<Id extends string = string, S extends Schema = Schema> {
  readonly [EVENT]: true
  readonly id: Id
  readonly schema: S
}

export type AnyEvent = EventDefinition<string, any>
/** The payload that completing the event takes. */
export type EventInput<E> = E extends EventDefinition<string, infer S> ? SchemaInput<S> : never
/** The payload that `ctx.waitForEvent` resolves with. */
export type EventPayload<E> = E extends EventDefinition<string, infer S> ? SchemaOutput<S> : never

/** Identifies one wait for one event. Pass it to whatever will complete the event. */
export type EventToken = string

/**
 * Defines an event that tasks can wait for with `ctx.waitForEvent`.
 *
 * @example
 * const approval = event({ id: "approval", schema: z.object({ ok: z.boolean() }) })
 */
export function event<const Id extends string, S extends Schema>(options: {
  id: Id
  schema: S
}): EventDefinition<Id, S> {
  assertId("event", options.id)
  return Object.freeze({ [EVENT]: true as const, id: options.id, schema: options.schema })
}

export const isEvent = (value: unknown): value is AnyEvent =>
  typeof value === "object" && value !== null && EVENT in value

/** IDs become Lambda, workflow and event names, so they are limited to what all of those accept. */
export function assertId(kind: string, id: string): void {
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id)) {
    throw new TypeError(
      `Invalid ${kind} id "${id}". Start with a letter and use at most 64 letters, digits, "-" or "_".`,
    )
  }
}
