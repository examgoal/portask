/**
 * `#/` lists all runs, `#/task/<id>` one task's, and `?run=<id>` after either opens a run.
 * `#/function/<id>` and `#/topic/<id>` show one of those.
 */
export function readRoute() {
  const [path = "", query = ""] = location.hash.slice(1).split("?")
  const [, kind, id] = /^\/(task|function|topic)\/(.+)$/.exec(path) ?? []
  return {
    ...(kind && id && { [kind as "task" | "function" | "topic"]: decodeURIComponent(id) }),
    run: new URLSearchParams(query).get("run") ?? undefined,
  } as { task?: string; function?: string; topic?: string; run?: string }
}

export function routeTo(task?: string, run?: string): string {
  return `#/${task ? `task/${encodeURIComponent(task)}` : ""}${run ? `?run=${encodeURIComponent(run)}` : ""}`
}

export const routeToFunction = (id: string): string => `#/function/${encodeURIComponent(id)}`
export const routeToTopic = (id: string): string => `#/topic/${encodeURIComponent(id)}`
