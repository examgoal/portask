/** A parsed cron expression: the values each field matches, in order. */
export interface CronFields {
  minute: number[]
  hour: number[]
  dayOfMonth: number[]
  month: number[]
  /** 0 is Sunday. */
  dayOfWeek: number[]
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]
const DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"]

/**
 * Parses standard five-field cron: numbers, names, `*`, lists, ranges and steps. Extensions such as
 * `L` or `#` are rejected because platforms disagree on them.
 */
export function parseCron(expression: string): CronFields {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) {
    throw new TypeError(
      `Cron "${expression}" needs five fields: minute, hour, day of month, month and day of week. It has ${fields.length}.`,
    )
  }
  const field = (index: number, label: string, min: number, max: number, names: string[] = [], base = 0) => {
    try {
      return parseField(fields[index]!, min, max, names, base)
    } catch (error) {
      throw new TypeError(`Cron "${expression}" has an invalid ${label}: ${(error as Error).message}`)
    }
  }
  // 7 is another way to write Sunday.
  const dayOfWeek = field(4, "day of week", 0, 7, DAYS).map((day) => day % 7)
  return {
    minute: field(0, "minute", 0, 59),
    hour: field(1, "hour", 0, 23),
    dayOfMonth: field(2, "day of month", 1, 31),
    month: field(3, "month", 1, 12, MONTHS, 1),
    dayOfWeek: [...new Set(dayOfWeek)].sort((a, b) => a - b),
  }
}

function parseField(field: string, min: number, max: number, names: string[], base: number): number[] {
  const values = new Set<number>()
  const read = (text: string): number => {
    const name = names.indexOf(text.toUpperCase())
    const value = name >= 0 ? name + base : /^\d+$/.test(text) ? Number(text) : Number.NaN
    if (!(value >= min && value <= max)) throw new Error(`"${text}" is not between ${min} and ${max}`)
    return value
  }
  for (const part of field.split(",")) {
    const [range = "", stepText, ...rest] = part.split("/")
    if (rest.length > 0) throw new Error(`"${part}" has more than one "/"`)
    const step = stepText === undefined ? 1 : /^[1-9]\d*$/.test(stepText) ? Number(stepText) : Number.NaN
    if (Number.isNaN(step)) throw new Error(`"${stepText}" is not a step`)
    let from: number
    let to: number
    if (range === "*") {
      // For days of the week, 7 repeats 0 and would throw a step off.
      ;[from, to] = [min, names === DAYS ? 6 : max]
    } else {
      const [start = "", end, ...more] = range.split("-")
      if (more.length > 0) throw new Error(`"${range}" is not a range`)
      from = read(start)
      // "5/15" means every 15 starting at 5.
      to = end !== undefined ? read(end) : stepText !== undefined ? max : from
      if (from > to) throw new Error(`the range "${range}" runs backwards`)
    }
    for (let value = from; value <= to; value += step) values.add(value)
  }
  return [...values].sort((a, b) => a - b)
}
