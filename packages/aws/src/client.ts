import { setTimeout as sleep } from "node:timers/promises"
import {
  GetDurableExecutionCommand,
  InvokeCommand,
  LambdaClient,
  ListDurableExecutionsByFunctionCommand,
  SendDurableExecutionCallbackFailureCommand,
  SendDurableExecutionCallbackSuccessCommand,
  StopDurableExecutionCommand,
} from "@aws-sdk/client-lambda"
import type { SNSClient } from "@aws-sdk/client-sns"
import type { SQSClient } from "@aws-sdk/client-sqs"
import { IdempotencyConflictError, NotFoundError } from "portask"
import {
  type ClientTransport,
  deserializeError,
  type Json,
  type RunRecord,
  type RunStatus,
  type StartRequest,
} from "portask/adapter"
import { createMessenger } from "./messages.ts"
import { ALIAS, assertTarget, executionName, functionName, type Location, type Target } from "./naming.ts"
import { fromErrorObject, toErrorObject } from "./runtime/errors.ts"

export interface AwsClientOptions extends Target {
  region?: string
  /** An existing Lambda client, for example with custom credentials. */
  lambda?: LambdaClient
  sns?: SNSClient
  sqs?: SQSClient
}

const STATUSES: Record<string, RunStatus> = {
  SUCCEEDED: "completed",
  FAILED: "failed",
  STOPPED: "cancelled",
  TIMED_OUT: "timed-out",
}

const MAX_REMEMBERED = 1_000
/** A new run shows up in Lambda's lookups about a second after it was accepted. */
const LOOKUP_DELAYS_MS = [200, 300, 500, 1_000, 1_000]

/** Lambda keeps an accepted run in its queue for this long at most, for example while it is throttled. */
const MAX_QUEUED_MS = 6 * 3_600_000

interface KnownRun {
  arn: string
  /** Set on runs this client started, until Lambda's lookups know them too. */
  acceptedAt?: Date
}

/** Connects a client to what is deployed on AWS. */
export function aws(options: AwsClientOptions): ClientTransport {
  assertTarget(options)
  const lambda = options.lambda ?? createLambda(options)
  const messenger = createMessenger({
    target: options,
    ...(options.region && { region: options.region }),
    ...(options.sns && { sns: options.sns }),
    ...(options.sqs && { sqs: options.sqs }),
    locate: () => locate(lambda),
  })
  const known = new Map<string, KnownRun>()

  const remember = (runId: string, run: KnownRun): KnownRun => {
    if (known.size >= MAX_REMEMBERED) known.delete(known.keys().next().value!)
    known.set(runId, run)
    return run
  }

  /** Run IDs are `<task>/<execution name>`. Lambda's APIs want an ARN that also has a generated part. */
  const find = async (runId: string): Promise<KnownRun> => {
    const { taskId, name } = parseRunId(runId)
    const command = new ListDurableExecutionsByFunctionCommand({
      FunctionName: functionName(options, taskId),
      DurableExecutionName: name,
      MaxItems: 1,
    })
    // It may have been started a moment ago by another process, so an empty answer is not final yet.
    for (const delay of [...LOOKUP_DELAYS_MS, undefined]) {
      const { DurableExecutions } = await lambda
        .send(command)
        .catch(rethrow(`There is no task "${taskId}" in ${options.app}/${options.stage}`))
      const arn = DurableExecutions?.[0]?.DurableExecutionArn
      if (arn) return remember(runId, { arn })
      if (delay !== undefined) await sleep(delay)
    }
    throw new NotFoundError(`There is no run "${runId}". Finished runs are deleted after their retention period.`)
  }

  /** Lambda accepts a used name with any input and returns the first run, so a conflict has to be looked for. */
  const assertSameInput = async (arn: string, payload: string, { taskId, idempotencyKey }: StartRequest) => {
    const first = await orNotFound(lambda.send(new GetDurableExecutionCommand({ DurableExecutionArn: arn })))
    if (first?.InputPayload === undefined || first.InputPayload === payload) return
    throw new IdempotencyConflictError(
      `Idempotency key "${idempotencyKey}" was already used for task "${taskId}" with a different input`,
    )
  }

  return {
    async start(request: StartRequest) {
      const { runId, arn, payload } = await startRun(lambda, options, request)
      if (!arn) return { runId }
      if (request.idempotencyKey !== undefined) await assertSameInput(arn, payload, request)
      remember(runId, { arn, acceptedAt: new Date() })
      return { runId }
    },

    async get(runId): Promise<RunRecord> {
      const { taskId } = parseRunId(runId)
      const run = known.get(runId) ?? (await find(runId))
      const execution = await orNotFound(lambda.send(new GetDurableExecutionCommand({ DurableExecutionArn: run.arn })))
      if (!execution) {
        const { acceptedAt } = run
        if (acceptedAt && Date.now() - acceptedAt.getTime() < MAX_QUEUED_MS) {
          return { id: runId, taskId, status: "running", startedAt: acceptedAt }
        }
        throw new NotFoundError(`There is no run "${runId}"`)
      }
      delete run.acceptedAt
      const status = STATUSES[execution.Status ?? ""] ?? "running"
      return {
        id: runId,
        taskId,
        status,
        startedAt: execution.StartTimestamp!,
        ...(execution.EndTimestamp && { endedAt: execution.EndTimestamp }),
        ...(execution.Result !== undefined && { output: JSON.parse(execution.Result) as Json }),
        ...(status === "timed-out" && {
          error: { name: "PortaskError", message: "The run took longer than its maxDuration" },
        }),
        ...((status === "failed" || status === "cancelled") && { error: fromErrorObject(execution.Error ?? {}) }),
      }
    },

    async cancel(runId) {
      const { arn } = known.get(runId) ?? (await find(runId))
      const command = new StopDurableExecutionCommand({
        DurableExecutionArn: arn,
        Error: toErrorObject({ name: "PortaskError", message: "The run was cancelled" }),
      })
      // A run that was started a moment ago can't be stopped until Lambda's lookups know it.
      for (const delay of [...LOOKUP_DELAYS_MS, undefined]) {
        if (await orNotFound(lambda.send(command))) return
        if (delay !== undefined) await sleep(delay)
      }
      throw new NotFoundError(`There is no run "${runId}"`)
    },

    async completeEvent(token, payload) {
      await lambda
        .send(
          new SendDurableExecutionCallbackSuccessCommand({
            CallbackId: token,
            Result: Buffer.from(JSON.stringify(payload)),
          }),
        )
        .catch(rethrowToken)
    },

    async failEvent(token, error) {
      await lambda
        .send(new SendDurableExecutionCallbackFailureCommand({ CallbackId: token, Error: toErrorObject(error) }))
        .catch(rethrowToken)
    },

    publish: messenger.publish,
    send: messenger.send,

    async call({ functionId, payload }) {
      const { FunctionError: failed, Payload: bytes } = await lambda
        .send(
          new InvokeCommand({
            FunctionName: functionName(options, functionId),
            Qualifier: ALIAS,
            Payload: Buffer.from(JSON.stringify(payload)),
          }),
        )
        .catch(rethrow(`Function "${functionId}" is not deployed to ${options.app}/${options.stage}`))
      const result = JSON.parse(Buffer.from(bytes ?? "null").toString()) as Json
      if (!failed) return result
      // Lambda passes on the name and message of an error, and its stack as lines.
      const { errorType, errorMessage, trace } = result as {
        errorType?: string
        errorMessage?: string
        trace?: string[]
      }
      throw deserializeError({
        name: errorType ?? "Error",
        message: errorMessage ?? `Function "${functionId}" failed`,
        ...(trace && { stack: trace.join("\n") }),
      })
    },
  }
}

/** Topics are addressed by ARN, which has the account's number in it. */
async function locate(lambda: LambdaClient): Promise<Location> {
  const { GetCallerIdentityCommand, STSClient } = await import("@aws-sdk/client-sts")
  const { credentials, region } = lambda.config
  const sts = new STSClient({ credentials, region })
  const { Account, Arn } = await sts.send(new GetCallerIdentityCommand({}))
  return { account: Account!, partition: Arn!.split(":")[1]!, region: await region() }
}

/** Starts a run through the Lambda API. Also used by tasks that start other tasks. */
export async function startRun(
  lambda: LambdaClient,
  target: Target,
  { taskId, payload, idempotencyKey }: StartRequest,
): Promise<{ runId: string; arn: string | undefined; payload: string }> {
  const name = executionName(target, taskId, idempotencyKey)
  // Sorted, so that equal inputs give equal text whatever order their keys are in.
  const text = JSON.stringify(sortKeys(payload as unknown as Json))
  const { DurableExecutionArn: arn } = await lambda
    .send(
      new InvokeCommand({
        FunctionName: functionName(target, taskId),
        Qualifier: ALIAS,
        InvocationType: "Event",
        DurableExecutionName: name,
        Payload: Buffer.from(text),
      }),
    )
    .catch((error) => {
      if (error.name === "DurableExecutionAlreadyStartedException") {
        throw new IdempotencyConflictError(
          `Idempotency key "${idempotencyKey}" was already used for task "${taskId}" with a different input`,
          { cause: error },
        )
      }
      return rethrow(`Task "${taskId}" is not deployed to ${target.app}/${target.stage}`)(error)
    })
  return { runId: `${taskId}/${name}`, arn, payload: text }
}

export const createLambda = ({ region }: { region?: string }): LambdaClient =>
  new LambdaClient(region ? { region } : {})

/** The latest runs of one task, newest first, without their output. */
export async function listRuns(options: AwsClientOptions, taskId: string, limit = 20): Promise<RunRecord[]> {
  assertTarget(options)
  const lambda = options.lambda ?? createLambda(options)
  const { DurableExecutions = [] } = await lambda
    .send(
      // Newest first is the default. `ReverseOrder` would start with the oldest.
      new ListDurableExecutionsByFunctionCommand({
        FunctionName: functionName(options, taskId),
        MaxItems: limit,
      }),
    )
    .catch(rethrow(`Task "${taskId}" is not deployed to ${options.app}/${options.stage}`))
  return DurableExecutions.map((execution) => ({
    id: `${taskId}/${execution.DurableExecutionName}`,
    taskId,
    status: STATUSES[execution.Status ?? ""] ?? "running",
    startedAt: execution.StartTimestamp!,
    ...(execution.EndTimestamp && { endedAt: execution.EndTimestamp }),
  }))
}

function parseRunId(runId: string): { taskId: string; name: string } {
  const slash = runId.indexOf("/")
  if (slash < 1 || slash === runId.length - 1) {
    throw new NotFoundError(`"${runId}" is not a run id. Expected "<task>/<name>".`)
  }
  return { taskId: runId.slice(0, slash), name: runId.slice(slash + 1) }
}

const rethrow =
  (notFound: string) =>
  (error: unknown): never => {
    if ((error as Error).name === "ResourceNotFoundException") throw new NotFoundError(notFound, { cause: error })
    throw error
  }

/** Lambda has separate errors for a token that it can't read and for one that was used or has expired. */
const rethrowToken = (error: Error): never => {
  if (error.name === "CallbackTimeoutException") {
    throw new NotFoundError("This event is no longer waiting: it was completed, failed or timed out", { cause: error })
  }
  const unreadable = error.name === "InvalidParameterValueException" && /callback id/i.test(error.message)
  if (unreadable) throw new NotFoundError(NO_WAIT, { cause: error })
  return rethrow(NO_WAIT)(error)
}

const NO_WAIT = "No task is waiting for this event token"

async function orNotFound<T>(request: Promise<T>): Promise<T | undefined> {
  try {
    return await request
  } catch (error) {
    if ((error as Error).name === "ResourceNotFoundException") return undefined
    throw error
  }
}

function sortKeys(value: Json): Json {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortKeys(value[key]!)]),
  )
}
