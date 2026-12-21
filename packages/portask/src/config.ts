import type { PlatformOptions } from "./task.ts"

export interface PortaskConfig {
  /** Names your project. Part of every deployed resource's name, so changing it deploys a new copy. */
  app: string
  /** Files that export tasks, as globs relative to the config file. Default `["src/tasks/**\/*.ts"]`. */
  tasks?: string[]
  /** Names of environment variables to copy from your shell to deployed tasks. */
  env?: string[]
  /** Default platform settings for every task. A task's own `platform` overrides them field by field. */
  platform?: PlatformOptions
}

/** Types a `portask.config.ts` file. */
export function defineConfig(config: PortaskConfig): PortaskConfig {
  if (!/^[a-z][a-z0-9-]{0,29}$/.test(config.app)) {
    throw new TypeError(
      `Invalid app name "${config.app}". Start with a lowercase letter and use at most 30 lowercase letters, digits or "-".`,
    )
  }
  return config
}
