import starlight from "@astrojs/starlight"
import { defineConfig } from "astro/config"
import linksValidator from "starlight-links-validator"
import llmsTxt from "starlight-llms-txt"

const repository = "https://github.com/examgoal/portask"

export default defineConfig({
  site: "https://examgoal.github.io",
  base: "/portask",
  trailingSlash: "always",
  integrations: [
    starlight({
      title: "portask",
      description: "Typed, durable background tasks for TypeScript that run in your own AWS account.",
      favicon: "/favicon.svg",
      customCss: ["./src/styles/theme.css"],
      social: [{ icon: "github", label: "GitHub", href: repository }],
      editLink: { baseUrl: `${repository}/edit/main/website/` },
      lastUpdated: true,
      plugins: [
        linksValidator(),
        llmsTxt({
          projectName: "portask",
          description:
            "portask is a TypeScript library for typed, durable background tasks. Tasks run on AWS Lambda durable functions in the user's own account, and locally with a dev server.",
          details: [
            "Rules that matter most when you write portask code:",
            "",
            "- A task is re-run from the top every time it resumes. Put side effects and changing values in `ctx.step`.",
            "- Return data from a step. Don't assign outer variables inside one.",
            "- Await every `ctx` call before the next. Use `ctx.all` or `ctx.map` for parallel work, never `Promise.all`.",
            "- Step results, inputs and outputs must be plain data, `Date`, `Map`, `Set`, `bigint`, `Uint8Array` or `Buffer`, up to 1 MB.",
          ].join("\n"),
          promote: ["index*", "start/**", "write/**"],
          demote: ["project/**"],
          // The short version has what it takes to write, start and test tasks.
          exclude: [
            "index",
            "start/local-development",
            "operate/**",
            "recipes/**",
            "project/**",
            "reference/{aws,cli,configuration}",
          ],
        }),
      ],
      sidebar: [
        {
          label: "Start here",
          items: ["start/quickstart", "start/how-it-works", "start/local-development"],
        },
        {
          label: "Write tasks",
          items: [
            "write/tasks",
            "write/steps",
            "write/waiting",
            "write/parallel",
            "write/schedules",
            "write/errors",
            "write/changing-tasks",
            "write/testing",
          ],
        },
        {
          label: "Use from your app",
          items: ["start/trigger"],
        },
        {
          label: "Run in production",
          items: [
            "operate/deploy",
            "operate/permissions",
            "operate/ci",
            "operate/secrets",
            "operate/monitoring",
            "operate/limits",
            "operate/checklist",
            "operate/troubleshooting",
          ],
        },
        { label: "Recipes", items: [{ autogenerate: { directory: "recipes" } }] },
        {
          label: "Reference",
          items: [
            "reference/configuration",
            "reference/task",
            "reference/context",
            "reference/client",
            "reference/errors",
            "reference/cli",
            "reference/aws",
            "reference/testing",
          ],
        },
        {
          label: "More",
          items: ["project/ai-agents", "project/status", "project/adapters"],
        },
      ],
    }),
  ],
})
