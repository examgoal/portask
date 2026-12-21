import type { StandardSchemaV1 } from "@standard-schema/spec"
import { ValidationError } from "./errors.ts"

/** Any Standard Schema: Zod, Valibot, ArkType and others. */
export type Schema<Input = any, Output = any> = StandardSchemaV1<Input, Output>

/** What callers pass in, before defaults and transforms. */
export type SchemaInput<S> = S extends Schema ? StandardSchemaV1.InferInput<S> : void
/** What the task receives, after defaults and transforms. */
export type SchemaOutput<S> = S extends Schema ? StandardSchemaV1.InferOutput<S> : void

const UNCHECKED = "portask"

/** A schema that gives a type without checking anything at run time. */
export function unchecked<T>(): Schema<T, T> {
  return {
    "~standard": { version: 1, vendor: UNCHECKED, validate: (value) => ({ value: value as T }) },
  }
}

export const isUnchecked = (schema: Schema): boolean => schema["~standard"].vendor === UNCHECKED

/** Parses a value, throwing a {@link ValidationError} that lists every issue. */
export async function parse<S extends Schema>(schema: S, value: unknown, what: string): Promise<SchemaOutput<S>> {
  let result = schema["~standard"].validate(value)
  if (result instanceof Promise) result = await result
  if (result.issues) {
    throw new ValidationError(
      what,
      result.issues.map((issue) => ({
        message: issue.message,
        path: (issue.path ?? []).map((part) => String(typeof part === "object" ? part.key : part)).join("."),
      })),
    )
  }
  return result.value as SchemaOutput<S>
}
