import type { PlatformOptions } from "./task.ts"

export interface HttpConfig {
  /** Lets web pages from other origins call your endpoints. Without it, browsers refuse. */
  cors?: {
    /** Such as `["https://shop.example"]`, or `["*"]` for every website. */
    origins: string[]
    /** Request headers to allow besides `content-type` and `authorization`. */
    headers?: string[]
    /** Allows cookies. Needs a list of origins, not `"*"`. */
    credentials?: boolean
  }
}

export const CORS_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]

export const corsHeaders = ({ headers = [] }: NonNullable<HttpConfig["cors"]>): string[] => [
  ...new Set(["content-type", "authorization", ...headers.map((name) => name.toLowerCase())]),
]

export interface PortaskConfig {
  /** Names your project. Part of every deployed resource's name, so changing it deploys a new copy. */
  app: string
  /** Files that export tasks, as globs relative to the config file. Default `["src/tasks/**\/*.ts"]`. */
  tasks?: string[]
  /** Files that export functions, topics and queues, like `tasks`. Default `["src/functions/**\/*.ts"]`. */
  functions?: string[]
  /** Settings for all `http` functions. */
  http?: HttpConfig
  /** Names of environment variables to copy from your shell to what you deploy. */
  env?: string[]
  /** Default platform settings for every task and function. Their own `platform` override them field by field. */
  platform?: PlatformOptions
}

/** Types a `portask.config.ts` file. */
export function defineConfig(config: PortaskConfig): PortaskConfig {
  if (!/^[a-z][a-z0-9-]{0,29}$/.test(config.app)) {
    throw new TypeError(
      `Invalid app name "${config.app}". Start with a lowercase letter and use at most 30 lowercase letters, digits or "-".`,
    )
  }
  const cors = config.http?.cors
  if (cors?.credentials && cors.origins.includes("*")) {
    throw new TypeError('http.cors: browsers refuse cookies with the origin "*". List your origins instead.')
  }
  return config
}
