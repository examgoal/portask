# @portask/cli

The `portask` command and local dashboard for [portask](https://examgoal.github.io/portask/).

```sh
npm install portask @portask/aws
npm install -D @portask/cli
```

| Command                                | What it does                                            |
| -------------------------------------- | ------------------------------------------------------- |
| `npx portask init`                     | Adds a config file and a first task to this folder      |
| `npx portask dev`                      | Runs your tasks on this machine, with a dashboard       |
| `npx portask trigger <task> '<input>'` | Starts a task. The input is JSON                        |
| `npx portask runs`                     | Lists recent runs, or shows or cancels one              |
| `npx portask deploy`                   | Deploys your tasks to AWS Lambda. Try `--dry-run` first |
| `npx portask destroy`                  | Deletes everything that was deployed for a stage        |

See [every option](https://examgoal.github.io/portask/reference/cli/), or start with the [quickstart](https://examgoal.github.io/portask/start/quickstart/).

## License

MIT
