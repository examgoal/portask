import { type Duration, durationToMs, isDuration } from "./duration.ts"
import { isNonRetryable, retryAfterOf } from "./errors.ts"

export interface RetryPolicy {
  /** Total attempts, including the first. Default `3`. */
  maxAttempts?: number
  /** Wait before the second attempt. Default `"1s"`. */
  initialDelay?: Duration
  /** Longest wait between attempts. Default `"5m"`. */
  maxDelay?: Duration
  /** Multiplies the wait after each attempt. `1` keeps it constant. Default `2`. */
  backoff?: number
  /** Shortens each wait by a random amount up to half, so retries don't arrive together. Default `true`. */
  jitter?: boolean
}

export interface ResolvedRetryPolicy {
  maxAttempts: number
  initialDelayMs: number
  maxDelayMs: number
  backoff: number
  jitter: boolean
}

/** Later policies override earlier ones field by field. `false` means a single attempt. */
export function resolveRetry(...policies: (RetryPolicy | false | undefined)[]): ResolvedRetryPolicy {
  let merged: RetryPolicy = {}
  for (const policy of policies) {
    if (policy === false) merged = { ...merged, maxAttempts: 1 }
    else if (policy) merged = { ...merged, ...policy }
  }
  const { maxAttempts = 3, initialDelay = "1s", maxDelay = "5m", backoff = 2, jitter = true } = merged
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new TypeError(`retry.maxAttempts must be a whole number of at least 1, got ${maxAttempts}`)
  }
  if (!(backoff >= 1)) throw new TypeError(`retry.backoff must be at least 1, got ${backoff}`)
  return {
    maxAttempts,
    initialDelayMs: durationToMs(initialDelay),
    maxDelayMs: durationToMs(maxDelay),
    backoff,
    jitter,
  }
}

/** Milliseconds to wait before the next attempt, or `null` when the step should fail for good. */
export function nextRetryDelay(
  policy: ResolvedRetryPolicy,
  error: unknown,
  failedAttempt: number,
  random: () => number = Math.random,
): number | null {
  if (isNonRetryable(error) || failedAttempt >= policy.maxAttempts) return null
  const retryAfter = retryAfterOf(error)
  // Often made from a header, so it can be something like "NaNs". Then the usual delay applies.
  if (isDuration(retryAfter)) return durationToMs(retryAfter)
  const delay = Math.min(policy.initialDelayMs * policy.backoff ** (failedAttempt - 1), policy.maxDelayMs)
  return Math.round(policy.jitter ? delay * (0.5 + random() / 2) : delay)
}
