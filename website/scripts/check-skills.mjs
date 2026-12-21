// Checks the agent skills against the Agent Skills format (https://agentskills.io/specification).
import { existsSync, globSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..")
const problems = []
const names = globSync("skills/*/", { cwd: root }).map((folder) => path.basename(folder))
const docs = path.join(root, "website/src/content/docs")

for (const name of names) {
  const file = `skills/${name}/SKILL.md`
  const report = (problem) => problems.push(`${file}: ${problem}`)
  const text = readFileSync(path.join(root, file), "utf8")
  const [, header = "", body = ""] = /^---\n(.*?)\n---\n(.*)$/s.exec(text) ?? []
  const fields = Object.fromEntries(header.split("\n").map((line) => line.split(/: (.*)/s).slice(0, 2)))
  if (fields.name !== name || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) report("`name` must match the folder")
  if (!fields.description || fields.description.length > 1024)
    report("needs a `description` of at most 1024 characters")
  // YAML would read these as something else than plain text.
  if (/: |\s#/.test(fields.description ?? "")) report('the `description` must not contain ": " or " #"')
  if (body.split("\n").length > 500) report("is longer than 500 lines")

  for (const page of globSync(`skills/${name}/**/*.md`, { cwd: root })) {
    const content = readFileSync(path.join(root, page), "utf8")
    for (const [, target] of content.matchAll(/\]\((?!https?:|#)([^)#]+)[^)]*\)/g)) {
      if (!existsSync(path.join(root, path.dirname(page), target))) problems.push(`${page}: ${target} does not exist`)
    }
    for (const [, slug] of content.matchAll(/https:\/\/examgoal\.github\.io\/portask\/([a-z/-]+)\//g)) {
      const found = [".md", ".mdx"].some((extension) => existsSync(path.join(docs, slug + extension)))
      if (!found) problems.push(`${page}: the docs have no page ${slug}`)
    }
  }
}

const read = (file) => JSON.parse(readFileSync(path.join(root, ".claude-plugin", file), "utf8"))
if (read("marketplace.json").plugins[0].name !== read("plugin.json").name) problems.push("The plugin has two names")

for (const problem of problems) console.error(problem)
console.log(`${names.length} skills checked`)
process.exit(problems.length > 0 || names.length === 0 ? 1 : 0)
