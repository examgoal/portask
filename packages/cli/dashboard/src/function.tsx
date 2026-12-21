import { useCallback, useEffect, useState } from "preact/hooks"
import { api, type FunctionCall, type FunctionSummary, type Json, type Overview } from "./api.ts"
import { ago, duration, pretty } from "./format.ts"
import { ErrorBox, JsonForm, Logs, Mark, stateOf, Value } from "./parts.tsx"
import { routeToFunction, routeToTopic } from "./route.ts"

interface FunctionViewProps {
  fn: FunctionSummary
  apiUrl: string | undefined
  /** Changes whenever the function was called. */
  version: number
  now: number
}

/** One plain function: how it is started, a form that does so, and its latest calls. */
export function FunctionView({ fn, apiUrl, version, now }: FunctionViewProps) {
  const [calls, setCalls] = useState<FunctionCall[]>()
  const load = useCallback(async () => setCalls(await api.calls(fn.id)), [fn.id])
  useEffect(() => void load().catch(() => {}), [load, version])
  return (
    <>
      <div class="runs-header">
        <h1 class="mono">{fn.id}</h1>
        <p class="muted about">{describe(fn, apiUrl)}</p>
      </div>
      {fn.kind === "http" && <RequestForm key={fn.id} route={fn.route!} />}
      {fn.kind === "queue" && (
        <MessageForm key={fn.id} submit="Send message" send={(value) => api.send(fn.id, value)} />
      )}
      {fn.kind === "fn" && <CallForm key={fn.id} fn={fn} />}
      <h2 class="section">Latest calls</h2>
      {calls?.length === 0 && <p class="empty">No calls since the dev server started.</p>}
      <ul class="calls">
        {calls?.map((call) => (
          <li key={call.id}>
            <Call call={call} now={now} />
          </li>
        ))}
      </ul>
    </>
  )
}

export function TopicView({ id, functions }: { id: string; functions: Overview["functions"] }) {
  const subscribers = functions.filter(({ topic }) => topic === id)
  return (
    <>
      <div class="runs-header">
        <h1 class="mono">{id}</h1>
        <p class="muted about">Topic</p>
      </div>
      <MessageForm key={id} submit="Publish message" send={(value) => api.publish(id, value)} />
      <h2 class="section">Subscribers</h2>
      {subscribers.length === 0 && <p class="empty">Nothing subscribes to this topic yet.</p>}
      <ul class="links">
        {subscribers.map((fn) => (
          <li key={fn.id}>
            <a class="mono" href={routeToFunction(fn.id)}>
              {fn.id}
            </a>
          </li>
        ))}
      </ul>
    </>
  )
}

function describe(fn: FunctionSummary, apiUrl: string | undefined) {
  switch (fn.kind) {
    case "http":
      return (
        <>
          <span class="mono">{fn.route}</span> on <span class="mono">{apiUrl}</span>
        </>
      )
    case "subscriber":
      return (
        <>
          Runs for every message of <a href={routeToTopic(fn.topic!)}>{fn.topic}</a>
        </>
      )
    case "queue":
      return "Queue"
    case "fn":
      if (fn.event) return `Runs on ${fn.event} events. The input here is one event`
      return fn.schedule ? `Runs on the schedule ${fn.schedule.cron} (${fn.schedule.timezone})` : "Function"
  }
}

function Call({ call, now }: { call: FunctionCall; now: number }) {
  const request = call.kind === "http" ? (call.input as { method: string; path: string }) : undefined
  const refused = request && Number(call.output) >= 400
  return (
    <details>
      <summary>
        <Mark state={call.status === "retrying" || refused ? "failed" : stateOf(call)} />
        <span class="mono name">
          {request ? `${request.method} ${request.path}` : call.input === undefined ? "No input" : oneLine(call.input)}
        </span>
        <span class="muted time">{duration((call.endedAt ?? now) - call.startedAt)}</span>
        <span class="muted detail">
          {request && call.output !== undefined && `${call.output}, `}
          {ago(call.startedAt, now)}
          {call.attempt > 1 && `, attempt ${call.attempt}`}
          {call.status === "retrying" && ", will be tried again"}
        </span>
      </summary>
      <div class="call-body">
        {!request && call.input !== undefined && (
          <Value title={call.kind === "fn" ? "Input" : "Message"} text={pretty(call.input)} />
        )}
        {!request && call.output !== undefined && <Value title="Output" text={pretty(call.output)} />}
        {call.error && <ErrorBox error={call.error} />}
        {call.logs.length > 0 && <Logs logs={call.logs} />}
      </div>
    </details>
  )
}

function MessageForm({ submit, send }: { submit: string; send: (value: Json) => Promise<unknown> }) {
  const [sent, setSent] = useState(0)
  return (
    <div class="try">
      <JsonForm
        label="Message"
        initial="{}"
        submit={submit}
        onSubmit={async (value) => {
          await send(value)
          setSent((count) => count + 1)
        }}
      />
      {sent > 0 && (
        <p class="muted" role="status">
          Sent {sent === 1 ? "once" : `${sent} times`}
        </p>
      )}
    </div>
  )
}

function CallForm({ fn }: { fn: FunctionSummary }) {
  const [output, setOutput] = useState<{ value: Json }>()
  const [error, setError] = useState<string>()
  const call = async (input?: Json) => {
    setOutput(undefined)
    setOutput({ value: await api.call(fn.id, input) })
  }
  return (
    <div class="try">
      {fn.takesInput ? (
        <JsonForm label="Input" initial="{}" submit="Call function" onSubmit={call} />
      ) : (
        <button
          type="button"
          class="primary"
          onClick={() => {
            setError(undefined)
            call().catch((cause) => setError(cause.message))
          }}
        >
          Call function
        </button>
      )}
      {error && (
        <p class="form-error" role="alert">
          {error}
        </p>
      )}
      {output && <Value title="Output" text={pretty(output.value)} />}
    </div>
  )
}

function RequestForm({ route }: { route: string }) {
  const [routeMethod, routePath] = route === "*" ? ["ANY", "/"] : (route.split(" ") as [string, string])
  const [method, setMethod] = useState(routeMethod === "ANY" ? "GET" : routeMethod)
  const [path, setPath] = useState(routePath)
  const [body, setBody] = useState("{}")
  const [answer, setAnswer] = useState<{ status: number; body: string }>()
  const [error, setError] = useState<string>()
  const hasBody = method !== "GET" && method !== "HEAD"
  const send = async (event: Event) => {
    event.preventDefault()
    setError(undefined)
    if (/[{}]/.test(path)) return setError("Fill in the parts of the path that are in braces")
    try {
      setAnswer(await api.request(method, path, hasBody ? body : undefined))
    } catch (cause) {
      setError((cause as Error).message)
    }
  }
  return (
    <form class="try json-form" onSubmit={send}>
      <div class="request-line">
        {routeMethod === "ANY" ? (
          <select aria-label="Method" value={method} onChange={(event) => setMethod(event.currentTarget.value)}>
            {["GET", "POST", "PUT", "PATCH", "DELETE"].map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        ) : (
          <span class="mono">{method}</span>
        )}
        <input
          class="mono"
          aria-label="Path"
          spellcheck={false}
          value={path}
          onInput={(event) => setPath(event.currentTarget.value)}
        />
        <button type="submit" class="primary">
          Send request
        </button>
      </div>
      {hasBody && (
        <label>
          Body
          <textarea
            class="mono"
            rows={3}
            spellcheck={false}
            value={body}
            onInput={(event) => setBody(event.currentTarget.value)}
          />
        </label>
      )}
      {error && (
        <p class="form-error" role="alert">
          {error}
        </p>
      )}
      {answer && (
        <div role="status">
          <h2>Response {answer.status}</h2>
          {answer.body && <pre>{formatJson(answer.body)}</pre>}
        </div>
      )}
    </form>
  )
}

const oneLine = (value: Json): string => pretty(value).replace(/\s+/g, " ")

function formatJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}
