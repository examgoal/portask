import { render } from "preact"
import { useCallback, useEffect, useState } from "preact/hooks"
import { api, type Overview, type RunDetail, type RunListItem, type ScheduleSummary, type TaskSummary } from "./api.ts"
import { ago, duration } from "./format.ts"
import { FunctionView, TopicView } from "./function.tsx"
import { readRoute, routeTo, routeToFunction, routeToTopic } from "./route.ts"
import { RunView } from "./run.tsx"
import "./style.css"
import { JsonForm, Mark, stateOf } from "./parts.tsx"

function App() {
  const [route, setRoute] = useState(readRoute)
  const [overview, setOverview] = useState<Overview>()
  const [runs, setRuns] = useState<RunListItem[]>()
  const [detail, setDetail] = useState<RunDetail>()
  const [missing, setMissing] = useState(false)
  const [connected, setConnected] = useState(true)
  const [now, setNow] = useState(Date.now)
  const [calls, setCalls] = useState(0)

  useEffect(() => {
    const update = () => setRoute(readRoute())
    addEventListener("hashchange", update)
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => {
      removeEventListener("hashchange", update)
      clearInterval(timer)
    }
  }, [])

  const loadRuns = useCallback(async () => setRuns(await api.runs(route.task)), [route.task])
  const loadDetail = useCallback(async () => {
    if (!route.run) return setDetail(undefined)
    try {
      setDetail(await api.run(route.run))
      setMissing(false)
    } catch {
      setDetail(undefined)
      setMissing(true)
    }
  }, [route.run])

  useEffect(() => void loadRuns().catch(() => {}), [loadRuns])
  useEffect(() => void loadDetail(), [loadDetail])

  useEffect(() => {
    const refreshAll = () => {
      api.overview().then(setOverview, () => {})
      loadRuns().catch(() => {})
      loadDetail()
    }
    const changes = new EventSource("/api/changes")
    changes.onopen = () => {
      setConnected(true)
      refreshAll()
    }
    changes.onerror = () => setConnected(false)
    changes.onmessage = ({ data }) => {
      const ids = JSON.parse(data) as string[]
      if (ids.includes("*")) return refreshAll()
      if (route.function && ids.includes(route.function)) setCalls((count) => count + 1)
      loadRuns().catch(() => {})
      if (route.run && ids.includes(route.run)) loadDetail()
    }
    return () => changes.close()
  }, [loadRuns, loadDetail, route.run, route.function])

  const task = overview?.tasks.find(({ id }) => id === route.task)
  const fn = overview?.functions.find(({ id }) => id === route.function)
  const showsRuns = !route.function && !route.topic
  const current = (selected: boolean) => (selected ? "page" : undefined)

  return (
    <div class={route.run ? "app has-run" : "app"}>
      <header class="top">
        <strong>{overview?.app ?? "portask"}</strong>
        <span class="muted">local dev</span>
        {!connected && (
          <span class="offline" role="status">
            Dev server stopped. Reconnecting…
          </span>
        )}
      </header>

      {overview?.loadError && (
        <div class="load-error" role="alert">
          <strong>Your latest changes don't build. The last working version is still loaded.</strong>
          <pre>{overview.loadError}</pre>
        </div>
      )}

      <nav class="tasks" aria-label="Tasks and functions">
        <a href={routeTo()} aria-current={current(showsRuns && !route.task)}>
          All runs
        </a>
        {!!overview?.tasks.length && <h2>Tasks</h2>}
        {overview?.tasks.map((item) => (
          <a key={item.id} href={routeTo(item.id)} aria-current={current(item.id === route.task)}>
            <span class="mono">{item.id}</span>
            {item.schedule && <Schedule schedule={item.schedule} now={now} />}
          </a>
        ))}
        {!!overview?.functions.length && <h2>Functions</h2>}
        {overview?.functions.map((item) => (
          <a key={item.id} href={routeToFunction(item.id)} aria-current={current(item.id === route.function)}>
            <span class="mono">{item.id}</span>
            {item.schedule ? (
              <Schedule schedule={item.schedule} now={now} />
            ) : (
              <span class="muted schedule">{item.route ?? item.topic ?? item.event ?? item.kind}</span>
            )}
          </a>
        ))}
        {!!overview?.topics.length && <h2>Topics</h2>}
        {overview?.topics.map((id) => (
          <a key={id} href={routeToTopic(id)} aria-current={current(id === route.topic)}>
            <span class="mono">{id}</span>
          </a>
        ))}
      </nav>

      {!showsRuns && (
        <main class="runs function">
          {fn && <FunctionView fn={fn} apiUrl={overview?.apiUrl} version={calls} now={now} />}
          {route.topic && overview?.topics.includes(route.topic) && (
            <TopicView id={route.topic} functions={overview.functions} />
          )}
          {overview && !fn && !overview.topics.includes(route.topic ?? "") && (
            <p class="empty">Your project no longer has this. Pick something else on the left.</p>
          )}
        </main>
      )}

      {showsRuns && (
        <main class="runs">
          <RunsHeader task={task} title={route.task ?? "All runs"} />
          {runs?.length === 0 && (
            <p class="empty">
              No runs yet.{" "}
              {task
                ? "Start one above, or trigger it from your code."
                : "Pick a task to start one, or trigger it from your code."}
            </p>
          )}
          <ul>
            {runs?.map((run) => (
              <li key={run.id}>
                <a href={routeTo(route.task, run.id)} aria-current={run.id === route.run ? "true" : undefined}>
                  <Mark state={stateOf(run)} />
                  <span class="mono name">{run.taskId}</span>
                  <span class="muted time">{duration((run.endedAt ?? now) - run.startedAt)}</span>
                  <span class="muted detail">
                    {ago(run.startedAt, now)}
                    {run.trigger === "schedule" && " by schedule"}
                    {run.trigger === "task" && " by another task"}
                  </span>
                </a>
              </li>
            ))}
          </ul>
        </main>
      )}

      {route.run && (
        <section class="run" aria-label="Run">
          <a class="back" href={routeTo(route.task)}>
            Back to runs
          </a>
          {detail?.run.id === route.run && <RunView {...detail} task={route.task} now={now} />}
          {missing && <p class="empty">This run no longer exists.</p>}
        </section>
      )}
    </div>
  )
}

function Schedule({ schedule, now }: { schedule: ScheduleSummary; now: number }) {
  return (
    <span class="muted schedule" title={`${schedule.cron} (${schedule.timezone})`}>
      {schedule.nextAt ? `next in ${duration(Math.max(0, schedule.nextAt - now))}` : schedule.cron}
    </span>
  )
}

function RunsHeader({ task, title }: { task: TaskSummary | undefined; title: string }) {
  const [open, setOpen] = useState(false)
  useEffect(() => setOpen(false), [task?.id])
  const start = async (input?: any) => {
    const { runId } = await api.start(task!.id, input === undefined ? { portask: 1 } : { portask: 1, input })
    setOpen(false)
    location.hash = routeTo(task!.id, runId)
  }
  return (
    <div class="runs-header">
      <h1 class={task ? "mono" : ""}>{title}</h1>
      {task && !open && (
        <button type="button" class="primary" onClick={() => (task.takesInput ? setOpen(true) : start())}>
          Run task
        </button>
      )}
      {task && open && (
        <JsonForm label="Input" initial="{}" submit="Run task" onSubmit={start} onCancel={() => setOpen(false)} />
      )}
    </div>
  )
}

render(<App />, document.getElementById("app")!)
