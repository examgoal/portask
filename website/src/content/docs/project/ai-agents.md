---
title: AI agents
description: Skills and text files that teach coding agents to write portask functions and tasks correctly.
---

Coding agents know how to write TypeScript, but durable tasks have rules they haven't seen often. portask comes with
**agent skills**: short instructions that an agent loads when it works on your functions and tasks.

| Skill               | Used for                                                         |
| ------------------- | ---------------------------------------------------------------- |
| `portask-functions` | Writing, calling and testing endpoints, topics, queues and other functions |
| `portask-tasks`     | Writing, changing, triggering and testing durable tasks          |
| `portask-aws`       | Deploying, configuring, watching and debugging both on AWS       |

They follow the open [Agent Skills](https://agentskills.io) format, which Claude Code, Codex, Cursor, GitHub Copilot and many
others read.

## Install them

With the [`skills`](https://github.com/vercel-labs/skills) command, for any agent:

```sh
npx skills add examgoal/portask
```

It asks which agents you use and puts the files in your project. Commit them, so that your whole team has them.

In Claude Code you can install them as a plugin instead:

```text
/plugin install portask --marketplace examgoal/portask
```

The skills are also part of the `portask` npm package, in `node_modules/portask/skills`, in the version that matches your
code.

## Or point your agent at the docs

These files are made for language models:

- [`llms.txt`](https://examgoal.github.io/portask/llms.txt) says what is there
- [`llms-small.txt`](https://examgoal.github.io/portask/llms-small.txt) has what an agent needs to write and test functions and tasks
- [`llms-full.txt`](https://examgoal.github.io/portask/llms-full.txt) has every page

## What to put in AGENTS.md

If you install nothing, these lines in your `AGENTS.md` or `CLAUDE.md` prevent the most common mistakes:

```text title="AGENTS.md"
## Functions and background tasks (portask)

- `src/functions` has ordinary functions: `http`, `subscribe`, `queue`, `fn`. Endpoints are public, so check who is calling.
  Messages and events can arrive twice. There is no CDK or SAM: the definitions in code are what gets deployed.
- Work with several steps or waits is a task. Tasks are in `src/tasks`. A task re-runs from the top each time it resumes, and finished `ctx` calls return their record.
- Put every side effect and every changing value (time, random, reads) in `ctx.step`. Return data from it. Never assign
  outer variables inside a step.
- Await each `ctx` call before the next. For parallel work use `ctx.all` or `ctx.map`, and use the `ctx` the branch is given.
- Steps can run more than once. Pass their `idempotencyKey` to payment and email services.
- Test with `createTestRunner` from `portask/testing`. Run locally with `npx portask dev`.
- Never run `portask deploy` or `portask destroy` without asking. `--dry-run` is fine.
- Docs: https://examgoal.github.io/portask/llms.txt
```
