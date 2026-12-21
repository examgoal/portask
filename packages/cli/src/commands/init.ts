import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { UserError } from "../errors.ts"
import { cyan, dim, green, print } from "../ui.ts"
import { command } from "./command.ts"

const configFile = (app: string) => `import type {} from "@portask/aws" // types the "aws" settings
import { defineConfig } from "portask"

export default defineConfig({
  app: "${app}",
  tasks: ["src/tasks/**/*.ts"],
  functions: ["src/functions/**/*.ts"],
  // Names of environment variables that your deployed code needs.
  env: [],
  platform: { aws: { memory: 512 } },
})
`

const taskFile = `import { task, unchecked } from "portask"

export const hello = task({
  id: "hello",
  // For input that is also checked at run time, use a schema from zod, Valibot or ArkType.
  input: unchecked<{ name: string }>(),
  run: async ({ name }, ctx) => {
    // Side effects go in steps. A finished step never runs again, even after a crash or a long sleep.
    const greeting = await ctx.step("greet", () => \`Hello, \${name}!\`)
    await ctx.sleep("pause", "5s")
    ctx.log.info("Woke up", { greeting })
    return { greeting }
  },
})
`

const functionFile = `import { http } from "portask"

// Open to everyone once it is deployed.
export const greet = http({
  id: "greet",
  route: "GET /hello/{name}",
  run: async ({ params }) => ({ greeting: \`Hello, \${params.name}!\` }),
})
`

export const init = command({
  usage: "init [app-name]",
  summary: "Add a config file, a first task and a first function to this folder",
  maxArgs: 1,
  flags: {},
  async run([name]) {
    const root = process.cwd()
    if (!existsSync(path.join(root, "package.json"))) {
      throw new UserError('There is no package.json here. Run "npm init" first, or go to your project\'s folder.')
    }
    const app = name ?? toAppName(path.basename(root))
    if (!/^[a-z][a-z0-9-]{0,29}$/.test(app)) {
      throw new UserError(
        `Invalid app name "${app}". Start with a lowercase letter and use at most 30 lowercase letters, digits or "-".`,
      )
    }
    await create(root, "portask.config.ts", configFile(app))
    await create(root, "src/tasks/hello.ts", taskFile)
    await create(root, "src/functions/greet.ts", functionFile)

    const manager = await packageManager(root)
    const install = manager === "npm" ? "npm install" : `${manager} add`
    const execute = { npm: "npx", pnpm: "pnpm", yarn: "yarn", bun: "bunx" }[manager]
    const { dependencies, devDependencies } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"))
    const installed = { ...dependencies, ...devDependencies }
    const missing = ["portask", "@portask/aws"].filter((dependency) => !installed[dependency])
    print("\nNext:")
    if (missing.length > 0) print(`  ${cyan(`${install} ${missing.join(" ")}`)}`)
    if (!installed["@portask/cli"]) print(`  ${cyan(`${install} -D @portask/cli`)}`)
    print(`  ${cyan(`${execute} portask dev`)}`)
    print(`  ${cyan(`${execute} portask trigger hello '{"name":"world"}' --wait`)} ${dim("in another terminal")}`)
  },
})

async function create(root: string, file: string, content: string): Promise<void> {
  const target = path.join(root, file)
  await mkdir(path.dirname(target), { recursive: true })
  try {
    await writeFile(target, content, { flag: "wx" })
    print(`${green("created")} ${file}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    print(dim(`kept    ${file}, which already exists`))
  }
}

export const toAppName = (folder: string): string =>
  folder
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, 30)
    .replace(/-+$/, "") || "my-app"

async function packageManager(root: string): Promise<"npm" | "pnpm" | "yarn" | "bun"> {
  const has = (file: string) => existsSync(path.join(root, file))
  if (has("pnpm-lock.yaml")) return "pnpm"
  if (has("yarn.lock")) return "yarn"
  if (has("bun.lock") || has("bun.lockb")) return "bun"
  if (has("package-lock.json")) return "npm"
  const running = process.env.npm_config_user_agent?.split("/")[0]
  return running === "pnpm" || running === "yarn" || running === "bun" ? running : "npm"
}
