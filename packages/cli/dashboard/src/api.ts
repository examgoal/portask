import type { Envelope, Json, SerializedError } from "portask/adapter"
import type { FunctionCall, LogLine, OperationRecord, RunState } from "portask/local"
import type { FunctionSummary, Overview, ScheduleSummary, TaskSummary } from "../../src/dev/server.ts"

export type {
  FunctionCall,
  FunctionSummary,
  Json,
  LogLine,
  OperationRecord,
  Overview,
  ScheduleSummary,
  SerializedError,
  TaskSummary,
}
export type RunListItem = Omit<RunState, "payload" | "output"> & { waiting: boolean }
export interface RunDetail {
  run: RunState & { waiting: boolean }
  operations: OperationRecord[]
  logs: LogLine[]
}

async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    ...(body !== undefined && {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  })
  const result = await response.json()
  if (result.error) throw new Error(result.error.message)
  return result.data
}

export const api = {
  overview: () => request<Overview>("/api/overview"),
  runs: (task?: string) => request<RunListItem[]>(`/api/runs${task ? `?task=${encodeURIComponent(task)}` : ""}`),
  run: (id: string) => request<RunDetail>(`/api/run?id=${encodeURIComponent(id)}`),
  start: (taskId: string, payload: Envelope) =>
    request<{ runId: string }>("/api/start", { taskId, payload, check: true }),
  calls: (id: string) => request<FunctionCall[]>(`/api/calls?function=${encodeURIComponent(id)}`),
  publish: (topicId: string, message: Json) => request<null>("/api/publish", { topicId, message, check: true }),
  send: (queueId: string, message: Json) => request<null>("/api/send", { queueId, message, check: true }),
  call: (functionId: string, input?: Json) =>
    request<Json>("/api/call", { functionId, payload: { portask: 1, ...(input !== undefined && { input }) } }),
  request: (method: string, path: string, body?: string) =>
    request<{ status: number; type: string | null; body: string }>("/api/request", {
      method,
      path,
      ...(body !== undefined && { body }),
    }),
  cancel: (runId: string) => request<null>("/api/cancel", { runId }),
  completeEvent: (token: string, payload: Json) =>
    request<null>("/api/events/complete", { token, payload, check: true }),
  failEvent: (token: string, message: string) =>
    request<null>("/api/events/fail", { token, error: { name: "Error", message } }),
}
