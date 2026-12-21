import { CallbackTimeoutError, DurableOperationError } from "@aws/durable-execution-sdk-js"
import { OperationError, type SerializedError, serializeError } from "portask/adapter"

/** The error shape shared by Lambda's API and the durable execution SDK. */
export interface ErrorObject {
  ErrorType?: string | undefined
  ErrorMessage?: string | undefined
  ErrorData?: string | undefined
  StackTrace?: string[] | undefined
}

/** `ErrorData` is the only field Lambda keeps as written, so the whole error travels in it. */
export function toErrorObject(error: SerializedError): ErrorObject {
  return { ErrorType: error.name, ErrorMessage: error.message, ErrorData: JSON.stringify(error) }
}

export function fromErrorObject({ ErrorType, ErrorMessage, ErrorData, StackTrace }: ErrorObject): SerializedError {
  return (
    parseData(ErrorData) ?? {
      name: ErrorType || "Error",
      message: ErrorMessage || "Unknown error",
      ...(StackTrace?.length && { stack: StackTrace.join("\n") }),
    }
  )
}

/** Throw this to the SDK so that it records the error in full. */
export class RecordedError extends DurableOperationError {
  readonly errorType: string
  readonly original: unknown

  constructor(original: unknown) {
    const error = serializeError(original)
    super(error.message, original instanceof Error ? original : undefined, JSON.stringify(error))
    this.errorType = error.name
    this.original = original
  }

  override toErrorObject(): ErrorObject & { ErrorData: string | undefined } {
    return { ErrorType: this.errorType, ErrorMessage: this.message, ErrorData: this.errorData }
  }
}

/** Reads back an error the SDK throws for an operation that failed for good. */
export function toOperationError(error: unknown): unknown {
  if (!(error instanceof DurableOperationError)) return error
  const { cause, message, errorData } = error
  if (error instanceof CallbackTimeoutError) return new OperationError({ name: error.name, message }, "timed-out")
  return new OperationError(
    parseData(errorData) ?? { name: cause?.name ?? error.name, message: cause?.message || message },
  )
}

function parseData(data: string | undefined): SerializedError | undefined {
  if (!data) return undefined
  try {
    const error = JSON.parse(data) as Partial<SerializedError> | null
    return typeof error?.name === "string" && typeof error.message === "string" ? (error as SerializedError) : undefined
  } catch {
    // Written by something other than portask.
    return undefined
  }
}
