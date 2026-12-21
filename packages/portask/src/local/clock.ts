export interface Clock {
  now(): number
  /** Calls `fn` at a point in time. Returns a function that cancels it. */
  at(time: number, fn: () => void): () => void
}

// setTimeout fires at once when the delay doesn't fit in 32 bits, about 24.8 days.
const MAX_TIMEOUT_MS = 2 ** 31 - 1

export const systemClock: Clock = {
  now: () => Date.now(),
  at(time, fn) {
    let timer: NodeJS.Timeout
    const arm = () => {
      const delay = time - Date.now()
      timer = delay > MAX_TIMEOUT_MS ? setTimeout(arm, MAX_TIMEOUT_MS) : setTimeout(fn, Math.max(0, delay))
    }
    arm()
    return () => clearTimeout(timer)
  },
}

/** A clock that only moves when told to, so tests don't wait. */
export class VirtualClock implements Clock {
  #now: number
  readonly #timers = new Set<{ time: number; fn: () => void }>()

  constructor(start: Date | number = Date.now()) {
    this.#now = Number(start)
  }

  now(): number {
    return this.#now
  }

  at(time: number, fn: () => void): () => void {
    const timer = { time, fn }
    this.#timers.add(timer)
    return () => this.#timers.delete(timer)
  }

  /** Jumps to the next timer and fires it. Returns `false` if there is none. */
  advance(): boolean {
    let next: { time: number; fn: () => void } | undefined
    for (const timer of this.#timers) if (!next || timer.time < next.time) next = timer
    if (!next) return false
    this.#timers.delete(next)
    this.#now = Math.max(this.#now, next.time)
    next.fn()
    return true
  }
}
