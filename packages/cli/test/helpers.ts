import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import path from "node:path"

// Inside this package, so that test projects find `portask` in its node_modules.
const parent = path.join(import.meta.dirname, ".tmp")

/** Makes a folder with the given files. Remove it by calling `remove`. */
export async function makeProject(files: Record<string, string>) {
  await mkdir(parent, { recursive: true })
  const root = await mkdtemp(path.join(parent, "project-"))
  const write = async (name: string, content: string) => {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true })
    await writeFile(path.join(root, name), content)
  }
  for (const [name, content] of Object.entries(files)) await write(name, content)
  return { root, write, remove: () => rm(root, { recursive: true, force: true }) }
}

export const config = `import { defineConfig } from "portask"
export default defineConfig({ app: "test" })
`
