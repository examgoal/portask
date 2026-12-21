/** `#/` lists all runs, `#/task/<id>` one task's, and `?run=<id>` after either opens a run. */
export function readRoute() {
  const [path = "", query = ""] = location.hash.slice(1).split("?")
  const task = /^\/task\/(.+)$/.exec(path)?.[1]
  return { task: task && decodeURIComponent(task), run: new URLSearchParams(query).get("run") ?? undefined }
}

export function routeTo(task?: string, run?: string): string {
  return `#/${task ? `task/${encodeURIComponent(task)}` : ""}${run ? `?run=${encodeURIComponent(run)}` : ""}`
}
