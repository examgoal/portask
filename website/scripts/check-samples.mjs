// Type-checks every TypeScript sample in the docs and in the agent skills.
//
// A block with a title such as `src/tasks/report.ts` becomes that file, so blocks on one page can
// import each other. Other blocks stand alone. Names that samples take for granted, such as `ctx`
// and `db`, are in samples/globals.d.ts. Mark a block with `no-check` to leave it out.
import { spawnSync } from "node:child_process"
import { cpSync, globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const website = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const repository = path.dirname(website)
const out = path.join(website, ".samples")
rmSync(out, { recursive: true, force: true })

const pages = ["website/src/content/docs/**/*.{md,mdx}", "skills/**/*.md", "README.md", "packages/*/README.md"].flatMap(
  (pattern) => globSync(pattern, { cwd: repository }),
)

let count = 0
for (const page of pages) {
  const folder = path.join(out, page.replace(/\.mdx?$/, ""))
  const lines = readFileSync(path.join(repository, page), "utf8").split("\n")
  for (let start = 0; start < lines.length; start++) {
    const [, indent, info] = /^( *)```tsx?\b(.*)$/.exec(lines[start]) ?? []
    if (info === undefined) continue
    const end = lines.findIndex((line, index) => index > start && line.trim() === "```")
    if (end < 0) throw new Error(`${page}:${start + 1} The code block is not closed`)
    if (!info.includes("no-check")) {
      if (count++ === 0 || !globSync("*", { cwd: folder }).length) {
        cpSync(path.join(website, "samples"), folder, { recursive: true, filter: (file) => !file.endsWith(".json") })
      }
      const file = path.join(folder, /title="([^"]+)"/.exec(info)?.[1] ?? `src/line-${start + 1}.ts`)
      mkdirSync(path.dirname(file), { recursive: true })
      // The blank lines make TypeScript report the line numbers of the page.
      const code = lines.slice(start + 1, end).map((line) => line.slice(indent.length))
      writeFileSync(file, `${"\n".repeat(start + 1)}${code.join("\n")}\nexport {}\n`)
    }
    start = end
  }
}

cpSync(path.join(website, "samples/tsconfig.json"), path.join(out, "tsconfig.json"))
const tsc = path.join(repository, "node_modules/typescript/bin/tsc")
const { stdout, status } = spawnSync(process.execPath, [tsc, "-p", out, "--pretty", "false"], {
  cwd: out,
  encoding: "utf8",
})
process.stdout.write(stdout)
console.log(status === 0 ? `${count} samples type-check` : `${count} samples, with the errors above`)
process.exit(status ?? 1)
