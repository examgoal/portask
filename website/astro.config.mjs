import starlight from "@astrojs/starlight"
import { defineConfig } from "astro/config"
import linksValidator from "starlight-links-validator"
import llmsTxt from "starlight-llms-txt"
import { dark, light } from "./src/code-themes.mjs"

const repository = "https://github.com/examgoal/portask"

export default defineConfig({
  site: "https://examgoal.github.io",
  base: "/portask",
  trailingSlash: "always",
  integrations: [
    starlight({
      title: "portask",
      description: "Typed serverless functions and durable tasks for TypeScript that run in your own AWS account.",
      favicon: "/favicon.svg",
      customCss: [
        "@fontsource-variable/geist/wght.css",
        "@fontsource-variable/geist-mono/wght.css",
        "./src/styles/theme.css",
      ],
      components: {
        Header: "./src/components/Header.astro",
        Hero: "./src/components/Hero.astro",
        Footer: "./src/components/Footer.astro",
      },
      expressiveCode: {
        themes: [dark, light],
        useStarlightUiThemeColors: false,
        styleOverrides: {
          borderRadius: "0.5rem",
          borderColor: "var(--line)",
          codeBackground: "var(--panel)",
          codeFontFamily: "var(--__sl-font-mono)",
          codeFontSize: "0.8125rem",
          codeLineHeight: "1.6",
          codePaddingBlock: "1.125rem",
          codePaddingInline: "1.25rem",
          uiFontFamily: "var(--__sl-font)",
          uiFontSize: "0.8125rem",
          frames: {
            shadowColor: "transparent",
            editorBackground: "var(--panel)",
            editorTabBarBackground: "var(--panel)",
            editorTabBarBorderColor: "var(--line)",
            editorTabBarBorderBottomColor: "var(--line)",
            editorActiveTabBackground: "transparent",
            editorActiveTabForeground: "var(--sl-color-gray-3)",
            editorActiveTabBorderColor: "transparent",
            editorActiveTabIndicatorTopColor: "transparent",
            editorActiveTabIndicatorBottomColor: "transparent",
            terminalBackground: "var(--panel)",
            terminalTitlebarBackground: "var(--panel)",
            terminalTitlebarBorderBottomColor: "var(--line)",
            terminalTitlebarForeground: "var(--sl-color-gray-3)",
          },
        },
      },
      social: [{ icon: "github", label: "GitHub", href: repository }],
      editLink: { baseUrl: `${repository}/edit/main/website/` },
      lastUpdated: true,
      plugins: [
        linksValidator(),
        llmsTxt({
          projectName: "portask",
          description:
            "portask is a TypeScript library for typed serverless functions (HTTP endpoints, topics, queues, schedules, AWS events) and durable background tasks. They run on AWS Lambda in the user's own account, and locally with a dev server.",
          details: [
            "Rules that matter most when you write portask code:",
            "",
            "- Use a function (`http`, `subscribe`, `queue`, `fn`) for short work that can start again from the beginning. Use a `task` for several steps, waits or long work.",
            "- `http` endpoints are public. Check who is calling. Messages and events can arrive twice.",
            "- A task is re-run from the top every time it resumes. Put side effects and changing values in `ctx.step`.",
            "- Return data from a step. Don't assign outer variables inside one.",
            "- Await every `ctx` call before the next. Use `ctx.all` or `ctx.map` for parallel work, never `Promise.all`.",
            "- Step results, inputs and outputs must be plain data, `Date`, `Map`, `Set`, `bigint`, `Uint8Array` or `Buffer`, up to 1 MB.",
          ].join("\n"),
          promote: ["index*", "start/**", "functions/**", "write/**"],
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
          items: ["start/quickstart", "start/local-development"],
        },
        {
          label: "Write functions",
          items: [
            "functions/overview",
            "functions/http",
            "functions/topics",
            "functions/queues",
            "functions/events",
            "functions/testing",
          ],
        },
        {
          label: "Write tasks",
          items: [
            "write/tasks",
            "start/how-it-works",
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
            "reference/functions",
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
