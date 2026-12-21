# @portask/cli

The `portask` command and local dashboard for [portask](https://examgoal.github.io/portask/).

```sh
npm install portask @portask/aws
npm install -D @portask/cli
```

| Command                              | What it does                                                    |
| ------------------------------------ | --------------------------------------------------------------- |
| `npx portask init`                   | Adds a config file, a first task and a first endpoint           |
| `npx portask dev`                    | Runs your tasks and functions on this machine, with a dashboard |
| `npx portask trigger <id> '<input>'` | Starts a task, calls a function or sends a message              |
| `npx portask runs`                   | Lists recent runs of tasks, or shows or cancels one             |
| `npx portask deploy`                 | Deploys your tasks and functions to AWS. Try `--dry-run` first  |
| `npx portask destroy`                | Deletes everything that was deployed for a stage                |

See [every option](https://examgoal.github.io/portask/reference/cli/), or start with the [quickstart](https://examgoal.github.io/portask/start/quickstart/).

## License

MIT
