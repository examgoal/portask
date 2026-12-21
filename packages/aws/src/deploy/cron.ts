import { PortaskError } from "portask"
import { parseCron } from "portask/adapter"

const DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"]

/**
 * Converts five-field cron to EventBridge's six-field form, which numbers days from 1 and can't
 * restrict the day of the month and the day of the week together.
 */
export function toAwsCron(expression: string): string {
  const { minute, hour, dayOfMonth, month, dayOfWeek } = parseCron(expression)
  const anyDate = dayOfMonth.length === 31
  const anyDay = dayOfWeek.length === 7
  if (!anyDate && !anyDay) {
    throw new PortaskError(
      `Cron "${expression}" sets both a day of the month and a day of the week, which AWS can't express. Use two tasks, or check one of them inside the task.`,
    )
  }
  const days = anyDay ? "?" : dayOfWeek.map((day) => DAYS[day]).join(",")
  const converted = `cron(${[
    compact(minute, 60),
    compact(hour, 24),
    anyDay ? compact(dayOfMonth, 31) : "?",
    compact(month, 12),
    days,
    "*",
  ].join(" ")})`
  if (converted.length > 256)
    throw new PortaskError(`Cron "${expression}" is too long for AWS once its steps are listed`)
  return converted
}

const compact = (values: number[], all: number): string => (values.length === all ? "*" : values.join(","))
