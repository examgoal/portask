import { useState } from "preact/hooks"
import type { Json, LogLine, OperationRecord, SerializedError } from "./api.ts"

export type State = "running" | "waiting" | "completed" | "failed" | "cancelled" | "timed-out"

export const stateOf = (item: { status: string; waiting?: boolean } | OperationRecord): State =>
  "waiting" in item && item.waiting ? "waiting" : (item.status as State)

const LABELS: Record<State, string> = {
  running: "Running",
  waiting: "Waiting",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  "timed-out": "Timed out",
}

/** Each state has its own shape as well as its own colour. */
export function Mark({ state, label = false }: { state: State; label?: boolean }) {
  return (
    <span class={`mark ${state}`}>
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        {state === "running" && <path d="M8 2a6 6 0 1 1-6 6" class="spin" />}
        {state === "waiting" && <circle cx="8" cy="8" r="5.5" stroke-dasharray="2.4 2" />}
        {state === "completed" && <path d="m3 8.5 3.2 3.2L13 4.8" />}
        {state === "failed" && <path d="m4 4 8 8m0-8-8 8" />}
        {state === "cancelled" && <path d="M3.5 8h9" />}
        {state === "timed-out" && <path d="M8 4v4.5l3 1.8M2.5 8a5.5 5.5 0 1 0 11 0 5.5 5.5 0 0 0-11 0" />}
      </svg>
      <span class={label ? "" : "sr-only"}>{LABELS[state]}</span>
    </span>
  )
}

interface JsonFormProps {
  label: string
  initial: string
  submit: string
  onSubmit: (value: Json) => Promise<unknown>
  onCancel?: () => void
}

export function JsonForm({ label, initial, submit, onSubmit, onCancel }: JsonFormProps) {
  const [text, setText] = useState(initial)
  const [error, setError] = useState<string>()
  const send = async (event: Event) => {
    event.preventDefault()
    let value: Json
    try {
      value = JSON.parse(text)
    } catch (cause) {
      return setError(`Not valid JSON: ${(cause as Error).message}`)
    }
    try {
      await onSubmit(value)
    } catch (cause) {
      setError((cause as Error).message)
    }
  }
  return (
    <form class="json-form" onSubmit={send}>
      <label>
        {label}
        <textarea
          class="mono"
          rows={Math.min(12, Math.max(3, text.split("\n").length))}
          spellcheck={false}
          value={text}
          onInput={(event) => {
            setText(event.currentTarget.value)
            setError(undefined)
          }}
        />
      </label>
      {error && (
        <p class="form-error" role="alert">
          {error}
        </p>
      )}
      <div class="actions">
        <button type="submit" class="primary">
          {submit}
        </button>
        {onCancel && (
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  )
}

export function ErrorBox({ error }: { error: SerializedError }) {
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

export function Value({ title, text }: { title: string; text: string }) {
  return (
    <>
      <h2>{title}</h2>
      <pre>{text}</pre>
    </>
  )
}

export function Logs({ logs }: { logs: readonly Pick<LogLine, "at" | "level" | "message" | "data">[] }) {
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
