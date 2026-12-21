import { type DurableLambdaHandler, withDurableExecution } from "@aws/durable-execution-sdk-js"
import type { LambdaClient } from "@aws-sdk/client-lambda"
import type { AnyTask } from "portask"
import { type ClientTransport, runTask } from "portask/adapter"
import { createLambda, startRun } from "../client.ts"
import { createMessenger } from "../messages.ts"
import { ALIAS, functionName, locationOf, type Target } from "../naming.ts"
import { LambdaEngine } from "./engine.ts"
import { RecordedError } from "./errors.ts"

export interface HandlerOptions extends Target {
  /** How the task reaches other tasks, topics and queues. Default: AWS. */
  transport?: Partial<Pick<ClientTransport, "start" | "publish" | "send">>
}

/** Wraps a task as a durable Lambda handler. `portask deploy` generates the call to this. */
export function createHandler(task: AnyTask, options: HandlerOptions): DurableLambdaHandler {
  const { transport = {} } = options
  let lambda: LambdaClient | undefined
  let arn = ""
  const messenger = createMessenger({ target: options, locate: async () => locationOf(arn) })
  return withDurableExecution(async (payload: unknown, context) => {
    arn = context.executionContext.durableExecutionArn
    try {
      return await runTask(task, {
        engine: new LambdaEngine(context, (taskId) => `${functionName(options, taskId)}:${ALIAS}`),
        runId: runIdFrom(task.id, context.executionContext.durableExecutionArn),
        payload,
        start: (request) => {
          if (transport.start) return transport.start(request)
          lambda ??= createLambda({})
          return startRun(lambda, options, request)
        },
        publish: transport.publish ?? messenger.publish,
        send: transport.send ?? messenger.send,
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
