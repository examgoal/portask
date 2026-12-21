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
| `packages/portask/src/functions`   | `http`, `topic`, `subscribe`, `queue`, `fn`, and what happens when one is called   |
| `packages/portask/src/adapter`     | The engine contract, and `runTask`, which turns `ctx` calls into engine operations |
| `packages/portask/src/local`       | The local engine behind `portask dev` and `portask/testing`                        |
| `packages/portask/src/conformance` | Scenarios that every engine must pass                                              |
| `packages/aws/src/runtime`         | The Lambda engine for tasks, and the handler for functions                         |
| `packages/aws/src/deploy`          | Bundling, and comparing a project with what is deployed. One file per AWS service  |
| `packages/cli`                     | Commands, the dev server and the dashboard                                         |
| `website`                          | The documentation. `pnpm --filter website dev` shows it while you write            |
| `skills`                           | Instructions for AI agents, which the `portask` package contains too               |

## Guidelines

- A change in behaviour that a task can notice needs a conformance case, so that every platform agrees.
- A change to types needs a case in `packages/portask/test/types.test-d.ts`. Errors in users' editors are part of the API.
- Tests never touch a real cloud account. `vitest.no-aws.ts` hides your credentials from them.
- A change that users notice also changes `website` and, if it affects how tasks are written, `skills`.
  `pnpm check:docs` type-checks every code sample in them.
- What runs record has to stay readable. Runs can last a year, so don't change what `encode`, `serializeError` or the
  `Envelope` write without a test that reads the old form.
- Run `pnpm changeset` to describe a change that users will notice.

## Trying it on AWS

`pnpm test:aws` deploys a throwaway stage to the account that you are signed in to, runs real tasks and functions, and deletes everything
again. It takes a few minutes and costs less than a cent. Run it before a release that changes `packages/aws`.

Findings from real accounts are especially useful. What has [not been tried yet](https://examgoal.github.io/portask/project/status/)
is a good start. `portask destroy --stage <name>` cleans up.

## Releasing

1. Run `pnpm changeset version`, which updates versions and changelogs, and merge the result into `main`.
2. Run the [Release workflow](https://github.com/examgoal/portask/actions/workflows/release.yml) on `main` with
   "Publish to npm" ticked. Without it, the workflow only builds, tests and packs.

The workflow signs in to npm as a [trusted publisher](https://docs.npmjs.com/trusted-publishers), so there is no token to
keep. A new package is the exception: npm needs it to exist first, so its first release uses a short-lived token in the
`NPM_TOKEN` secret. npm then holds that release until a maintainer approves it under "Staged Packages" on npmjs.com, even
though the workflow already reports success.
