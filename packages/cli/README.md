# @portask/cli

The `portask` command and local dashboard for [portask](https://github.com/examgoal/portask#readme).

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

Read the [guide](https://github.com/examgoal/portask/blob/main/docs/guide.md) or [Deploying to AWS](https://github.com/examgoal/portask/blob/main/docs/deploy-aws.md).

## License

MIT
