// Names that samples use without defining them.
import type { Client, EventDefinition, RunHandle, Schema, TaskContext } from "portask"
import type * as sampleFunctions from "./src/functions/index"
import type * as sampleTasks from "./src/tasks/index"

declare global {
  interface User {
    id: string
    name: string
    email: string
  }
  const ctx: TaskContext
  const client: Client<typeof sampleTasks & typeof sampleFunctions>
  const run: RunHandle<"resize-image", { key: string }>
  const approval: EventDefinition<"approval", Schema<{ ok: boolean }>>
  const sendEmail: typeof sampleTasks.sendEmail
  const sendSurvey: typeof sampleTasks.onboard
  const user: User
  const id: string
  const url: string
  const token: string
  const amount: number
  const order: { id: string; total: number }
  const trip: { from: string; to: string }
  const shops: string[]

  const db: {
    users: { get(id: string): Promise<User> }
    orders: {
      get(id: string): Promise<{ id: string; total: number } | undefined>
      insert(order: unknown): Promise<void>
      listFor(userId: string): Promise<{ id: string }[]>
    }
  }
  const orm: { users: { find(id: string): Promise<User & { save(): void }> } }
  const mailer: { send(to: string, text?: string): Promise<string> }
  const slack: {
    askManager(who: User | string, token: string): Promise<void>
    escalate(user: User): Promise<void>
    post(channel: string, text: string): Promise<void>
  }
  const images: { resize(url: string, width: number): Promise<string> }
  const payments: { charge(order: unknown, options?: { idempotencyKey: string }): Promise<{ id: string }> }
  const crm: { add(user: User): Promise<string> }
  const flights: { book(trip: unknown): Promise<{ id: string }>; cancel(id: string): Promise<void> }
  const hotels: { book(trip: unknown): Promise<{ id: string }> }
  function sumOrders(shop: string): Promise<number>
  function syncShop(shop: string): Promise<void>
  function sendDigest(since: Date): Promise<void>
  function buildReport(day: Date): Promise<{ rows: number }>
}
