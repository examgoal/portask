import { useEffect, useState } from "preact/hooks"
import { api, type LogLine, type RunDetail, type SerializedError } from "./api.ts"
import { clock, duration, type OperationNode, pretty, toTree } from "./format.ts"
import { JsonForm, Mark, stateOf } from "./parts.tsx"
import { routeTo } from "./route.ts"

const TYPE_LABELS: Record<OperationNode["type"], string> = {
  step: "step",
  sleep: "sleep",
  call: "task",
  event: "event",
  "fan-out": "parallel",
  branch: "branch",
}

const INTERNAL: Record<string, string> = {
  $now: "ctx.now()",
  $uuid: "ctx.uuid()",
  $parse: "validation",
  "$on-failure": "onFailure",
  "$schedule-input": "schedule input",
}

export function RunView({ run, operations, logs, task, now }: RunDetail & { task: string | undefined; now: number }) {
  const [rerun, setRerun] = useState(false)
  const [error, setError] = useState<string>()
  useEffect(() => {
    setRerun(false)
    setError(undefined)
  }, [run.id])
  const start = async (input?: any) => {
    const { input: _, ...payload } = run.payload
    const { runId } = await api.start(run.taskId, input === undefined ? payload : { portask: 1, input })
    location.hash = routeTo(task, runId)
  }
  const { input } = run.payload
  const active = operations
    .filter(({ type }) => type === "step")
    .reduce((sum, op) => sum + ((op.endedAt ?? now) - op.startedAt), 0)

  return (
    <>
      <div class="run-header">
        <h1 class="mono">{run.taskId}</h1>
        <Mark state={stateOf(run)} label />
        <div class="actions">
          <button
            type="button"
            onClick={() => {
              if (input === undefined) start().catch((cause) => setError(cause.message))
              else setRerun(true)
            }}
          >
            Run again
          </button>
          {run.status === "running" && (
            <button
              type="button"
              class="danger"
              onClick={() => api.cancel(run.id).catch((cause) => setError(cause.message))}
            >
              Cancel run
            </button>
          )}
        </div>
      </div>
      {error && (
        <p class="form-error" role="alert">
          {error}
        </p>
      )}
      {rerun && (
        <JsonForm
          label="Input"
          initial={JSON.stringify(input, null, 2)}
          submit="Run task"
          onSubmit={start}
          onCancel={() => setRerun(false)}
        />
      )}
      <dl class="facts">
        <div>
          <dt>Run</dt>
          <dd class="mono">{run.id}</dd>
        </div>
        <div>
          <dt>Started</dt>
          <dd>{clock(run.startedAt)}</dd>
        </div>
        <div>
          <dt>Duration</dt>
          <dd>{duration((run.endedAt ?? now) - run.startedAt)}</dd>
        </div>
        <div>
          <dt>In steps</dt>
          <dd>{duration(active)}</dd>
        </div>
        <div>
          <dt title="Each time a run resumes, its function runs again from the top and skips finished steps.">
            Replays
          </dt>
          <dd>{Math.max(0, run.invocations - 1)}</dd>
        </div>
        {run.key && (
          <div>
            <dt>Idempotency key</dt>
            <dd class="mono">{run.key}</dd>
          </div>
        )}
        {run.parent && (
          <div>
            <dt>Called by</dt>
            <dd>
              <a class="mono" href={routeTo(task, run.parent.runId)}>
                {run.parent.runId}
              </a>
            </dd>
          </div>
        )}
      </dl>

      {run.error && <ErrorBox error={run.error} />}

      <h2>Timeline</h2>
      {operations.length === 0 && <p class="empty">This run has no steps.</p>}
      <ol class="timeline">
        {toTree(operations).map((node) => (
          <Operation key={node.id} node={node} task={task} now={now} over={run.status !== "running"} />
        ))}
      </ol>

      {run.status === "completed" && <Value title="Output" text={pretty(run.output)} />}
      {input !== undefined && <Value title="Input" text={pretty(input)} />}
      {logs.length > 0 && <Logs logs={logs} />}
    </>
  )
}

interface OperationProps {
  node: OperationNode
  task: string | undefined
  now: number
  /** The run has ended, so an unfinished operation was stopped. */
  over: boolean
}

function Operation({ node, task, now, over }: OperationProps) {
  const unfinished = node.endedAt === undefined
  const state = over && unfinished ? "cancelled" : stateOf(node)
  const isWait = node.type === "sleep" || node.type === "event" || node.type === "call"
  const waitingFor = !over && node.status === "waiting" && describeWait(node, now)
  const awaitsEvent = !over && unfinished && node.type === "event" && node.token && !node.arrived
  const hasDetails = node.type !== "sleep" && node.type !== "fan-out" && (node.result !== undefined || node.error)

  const line = (
    <>
      <Mark state={state} />
      <span class="name mono">{INTERNAL[node.name] ?? node.name}</span>
      <span class="type">{TYPE_LABELS[node.type]}</span>
      {node.attempt > 1 && <span class="attempts">attempt {node.attempt}</span>}
      <span class="time">
        {waitingFor || (state === "cancelled" ? "stopped" : duration((node.endedAt ?? now) - node.startedAt))}
      </span>
    </>
  )
  return (
    <li class={isWait ? "wait" : ""}>
      {hasDetails ? (
        <details>
          <summary>{line}</summary>
          {node.error ? <ErrorBox error={node.error} /> : <pre>{pretty(node.result)}</pre>}
          {node.childRunId && <a href={routeTo(task, node.childRunId)}>Open the {node.name} run</a>}
        </details>
      ) : (
        <div class="line">{line}</div>
      )}
      {!hasDetails && node.childRunId && (
        <a class="child" href={routeTo(task, node.childRunId)}>
          Open the {node.name} run
        </a>
      )}
      {awaitsEvent && <CompleteEvent token={node.token!} eventId={node.eventId!} />}
      {node.children.length > 0 && (
        <ol>
          {node.children.map((child) => (
            <Operation key={child.id} node={child} task={task} now={now} over={over} />
          ))}
        </ol>
      )}
    </li>
  )
}

function describeWait(node: OperationNode, now: number): string {
  const left = node.wakeAt !== undefined && duration(Math.max(0, node.wakeAt - now))
  if (node.type === "sleep") return `${left} left`
  if (node.type === "event" && node.notified) return `times out in ${left}`
  if (node.type === "call") return duration(now - node.startedAt)
  return `retries in ${left}`
}

function CompleteEvent({ token, eventId }: { token: string; eventId: string }) {
  const [open, setOpen] = useState(false)
  if (!open) {
    return (
      <button type="button" class="complete" onClick={() => setOpen(true)}>
        Complete “{eventId}”
      </button>
    )
  }
  return (
    <JsonForm
      label={`Payload for “${eventId}”`}
      initial="{}"
      submit="Complete event"
      onSubmit={(payload) => api.completeEvent(token, payload)}
      onCancel={() => setOpen(false)}
    />
  )
}

function ErrorBox({ error }: { error: SerializedError }) {
  return (
    <div class="error">
      <strong>{error.name}</strong>
      <p>{error.message}</p>
      {error.cause && (
        <>
          <span class="muted">Caused by</span>
          <ErrorBox error={error.cause} />
        </>
      )}
      {!error.cause && error.stack && (
        <details>
          <summary>Stack trace</summary>
          <pre>{error.stack}</pre>
        </details>
      )}
    </div>
  )
}

function Value({ title, text }: { title: string; text: string }) {
  return (
    <>
      <h2>{title}</h2>
      <pre>{text}</pre>
    </>
  )
}

function Logs({ logs }: { logs: LogLine[] }) {
  return (
    <>
      <h2>Logs</h2>
      <ol class="logs mono">
        {logs.map((line, index) => (
          <li key={index} class={line.level}>
            <time dateTime={new Date(line.at).toISOString()}>{new Date(line.at).toLocaleTimeString()}</time>
            <span class="level">{line.level}</span>
            <span>
              {line.message} {line.data && <span class="muted">{JSON.stringify(line.data)}</span>}
            </span>
          </li>
        ))}
      </ol>
    </>
  )
}
