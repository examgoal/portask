import { type ClientTransport, devServer } from "portask"
import { findDevServer } from "../dev/index.ts"
import type { Project } from "../project.ts"

/** Reaches the project's dev server, or AWS when a stage is given. */
export async function connect(project: Project, values: { stage?: string; region?: string }): Promise<ClientTransport> {
  const { stage, region } = values
  if (stage === undefined) return devServer({ url: await findDevServer(project) })
  // Loaded only when needed, because the AWS SDK is slow to load.
  const { aws } = await import("@portask/aws")
  return aws({ app: project.config.app, stage, ...(region && { region }) })
}
