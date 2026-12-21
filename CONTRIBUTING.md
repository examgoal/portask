# Contributing

Thanks for helping. For anything bigger than a small fix, please open an issue first.

```sh
corepack enable
pnpm install
pnpm build      # the CLI's tests and the example use the built packages
pnpm test
pnpm typecheck
pnpm lint       # pnpm format fixes most of it
```

You need Node 22.13 or newer. Rebuild after changing `packages/portask`, or the CLI will use the old version.

## Where things are

| Folder                             |                                                                                    |
| ---------------------------------- | ---------------------------------------------------------------------------------- |
| `packages/portask/src`             | Tasks, `ctx`, the client and everything a user's code touches                      |
| `packages/portask/src/adapter`     | The engine contract, and `runTask`, which turns `ctx` calls into engine operations |
| `packages/portask/src/local`       | The local engine behind `portask dev` and `portask/testing`                        |
| `packages/portask/src/conformance` | Scenarios that every engine must pass                                              |
| `packages/aws/src/runtime`         | The Lambda engine                                                                  |
| `packages/aws/src/deploy`          | Bundling, and comparing a project with what is deployed                            |
| `packages/cli`                     | Commands, the dev server and the dashboard                                         |

## Guidelines

- A change in behaviour that a task can notice needs a conformance case, so that every platform agrees.
- A change to types needs a case in `packages/portask/test/types.test-d.ts`. Errors in users' editors are part of the API.
- Tests never touch a real cloud account. `vitest.no-aws.ts` hides your credentials from them.
- Run `pnpm changeset` to describe a change that users will notice.

## Trying it on AWS

Findings from real accounts are especially useful. What has [not been tried yet](docs/deploy-aws.md#what-has-been-tested)
is a good start. `portask destroy --stage <name>` cleans up.

## Releasing

`pnpm changeset version` updates versions and changelogs. Once that is on `main`, `pnpm release` builds the packages,
publishes every version that isn't on npm yet and tags it. `git push --follow-tags` shares the tags.

Always publish with `pnpm release`, not `npm publish`: only pnpm replaces the `workspace:` versions in the packages.
