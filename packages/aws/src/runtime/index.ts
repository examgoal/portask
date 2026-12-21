import { type DurableLambdaHandler, withDurableExecution } from "@aws/durable-execution-sdk-js"
import type { LambdaClient } from "@aws-sdk/client-lambda"
import type { AnyTask } from "portask"
import { type ClientTransport, runTask } from "portask/adapter"
import { createLambda, startRun } from "../client.ts"
import { ALIAS, functionName, type Target } from "../naming.ts"
import { LambdaEngine } from "./engine.ts"
import { RecordedError } from "./errors.ts"

export interface HandlerOptions extends Target {
  /** How `ctx.start` starts other runs. Default: the Lambda API. */
  transport?: Pick<ClientTransport, "start">
}

/** Wraps a task as a durable Lambda handler. `portask deploy` generates the call to this. */
export function createHandler(task: AnyTask, options: HandlerOptions): DurableLambdaHandler {
  let lambda: LambdaClient | undefined
  return withDurableExecution(async (payload: unknown, context) => {
    try {
      return await runTask(task, {
        engine: new LambdaEngine(context, (taskId) => `${functionName(options, taskId)}:${ALIAS}`),
        runId: runIdFrom(task.id, context.executionContext.durableExecutionArn),
        payload,
        start: (request) => {
          if (options.transport) return options.transport.start(request)
          lambda ??= createLambda({})
          return startRun(lambda, options, request)
        },
      })
    } catch (error) {
      throw new RecordedError(error)
    }
  })
}

/** `arn:...:function:<name>:<version>/durable-execution/<execution name>/<id>`, as the client names it. */
function runIdFrom(taskId: string, arn: string): string {
  const name = /\/durable-execution\/([^/]+)\//.exec(arn)?.[1]
  return name ? `${taskId}/${name}` : arn
}
