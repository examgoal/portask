// Stand-ins for a database and other services.
import type { EventToken } from "portask"

export interface User {
  id: string
  name: string
  email: string
  createdAt: Date
}

const users: User[] = [{ id: "u1", name: "Ada", email: "ada@example.com", createdAt: new Date("2026-01-15T09:30:00Z") }]

export const findUser = (id: string): User | undefined => users.find((user) => user.id === id)

export function sendMail(to: string, subject: string, attempt: number): string {
  // The first try fails, to show a retry in the dashboard.
  if (attempt === 1) throw new Error("The mail server is busy")
  console.log(`mail to ${to}: ${subject}`)
  return `mail-${subject.length}`
}

export function askManager(user: User, token: EventToken): void {
  console.log(`Approve ${user.name}? Answer in the dashboard, or with this token:\n${token}`)
}

export const addToCrm = (user: User): string => `crm-${user.id}`

export const listShops = (): string[] => ["berlin", "lisbon", "oslo"]

export const sumOrders = (shop: string): number => shop.length * 100
