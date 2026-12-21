---
title: The command line
description: Every portask command and its options.
---

Install `@portask/cli` as a dev dependency and run commands with `npx portask`. `portask <command> --help` prints this too.

## `portask init [app-name]`

Adds `portask.config.ts`, `src/tasks/hello.ts` and `src/functions/greet.ts`. Existing files are kept.

## `portask dev`

Runs your tasks and functions on this machine, with a [dashboard](/portask/start/local-development/).

| Option            |                                                        |
| ----------------- | ------------------------------------------------------ |
| `--port <number>` | Port to listen on. Default: 4400, or the next free one |
| `--api-port <number>` | Port for your [HTTP endpoints](/portask/functions/http/). Default: the one after `--port` |
| `--no-schedules`  | Don't start anything on a schedule                     |

## `portask trigger <id> [input]`

Starts a task, calls an `fn`, or sends a message to a queue or topic. The input is JSON.

| Option            |                                                         |
| ----------------- | ------------------------------------------------------- |
| `--wait`          | For a task: wait for the run to finish and print its output |
| `--key <text>`    | For a task: the same key never starts a second run      |
| `--delay <time>`  | For a queue: hold the message back, for example `30s`   |
| `--stage <name>`  | Use this stage on AWS instead of the dev server         |
| `--region <name>` | AWS region                                              |
| `--json`          | Print JSON, for scripts                                 |

With `--wait`, the exit code is 1 if the run doesn't complete.

## `portask runs [run-id]`

Lists recent runs, or shows or cancels one.

| Option             |                                                 |
| ------------------ | ----------------------------------------------- |
| `--task <id>`      | Only runs of this task                          |
| `--limit <number>` | How many to list, up to 200. Default: 20        |
| `--cancel`         | Cancel the given run                            |
| `--stage <name>`   | Use this stage on AWS instead of the dev server |
| `--region <name>`  | AWS region                                      |
| `--json`           | Print JSON, for scripts                         |

## `portask deploy`

[Deploys](/portask/operate/deploy/) your tasks and functions to AWS, and prints the address of your endpoints.

| Option            |                                                              |
| ----------------- | ------------------------------------------------------------ |
| `--stage <name>`  | Which copy of the app to deploy. Default: `dev`              |
| `--region <name>` | AWS region                                                   |
| `--dry-run`       | Show what would change, and change nothing                   |
| `--prune`         | Also delete what is deployed but no longer in the project    |
| `--yes`           | Don't ask before deleting                                    |

## `portask destroy --stage <name>`

Stops active runs and deletes everything that was deployed for a stage, apart from logs.

| Option            |                                                |
| ----------------- | ---------------------------------------------- |
| `--region <name>` | AWS region                                     |
| `--dry-run`       | Show what would be deleted, and delete nothing |
| `--yes`           | Don't ask first                                |

## Environment variables

| Variable                    |                                                                  |
| --------------------------- | ---------------------------------------------------------------- |
| `PORTASK_DEV_URL`           | Where `devServer()`, `trigger` and `runs` look for `portask dev` |
| `AWS_PROFILE`, `AWS_REGION` | As for the AWS CLI                                               |

## JSON output

`--json` prints times as ISO strings. Values that JSON doesn't have, such as `Map` or `bigint`, are written the way portask
stores them: `{ "$portask": "bigint", "v": "10" }`.
