import { createHash } from "node:crypto"
import { PortaskError } from "portask"

export interface Target {
  /** The `app` in your `portask.config.ts`. */
  app: string
  /** Which copy of the app, for example `"prod"` or `"dev"`. */
  stage: string
}

/** New versions go live by moving this alias, so callers never need a version number. */
export const ALIAS = "live"

const MAX_FUNCTION_NAME = 64

/** `app` and `stage` can't contain "_", so two different targets never share a name. */
export function functionName({ app, stage }: Target, taskId: string): string {
  return shorten(`${app}_${stage}_${taskId}`, MAX_FUNCTION_NAME)
}

export const resourcePrefix = ({ app, stage }: Target): string => `${app}_${stage}_`

/** Cuts a name to a length, replacing the end with a hash so that it stays unique. */
export function shorten(name: string, length: number): string {
  return name.length <= length ? name : `${name.slice(0, length - 9)}-${hash(name).slice(0, 8)}`
}

/**
 * Lambda execution names are unique per account and region, limited to 64 characters, and double as
 * the idempotency key.
 */
export function executionName({ app, stage }: Target, taskId: string, idempotencyKey?: string): string {
  return idempotencyKey === undefined
    ? crypto.randomUUID()
    : `key-${hash(JSON.stringify([app, stage, taskId, idempotencyKey])).slice(0, 48)}`
}

export function assertTarget({ app, stage }: Target): void {
  if (!/^[a-z][a-z0-9-]{0,29}$/.test(app)) throw new PortaskError(`Invalid app name "${app}"`)
  if (!/^[a-z][a-z0-9-]{0,15}$/.test(stage)) {
    throw new PortaskError(
      `Invalid stage "${stage}". Start with a lowercase letter and use at most 16 lowercase letters, digits or "-".`,
    )
  }
}

export const hash = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex")
