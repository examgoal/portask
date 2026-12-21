# Basic example

An onboarding flow that sleeps, waits for a manager and welcomes a user in parallel, plus a scheduled report.

From the repository's root:

```sh
pnpm install && pnpm build
cd examples/basic
pnpm dev      # open http://127.0.0.1:4400
pnpm client   # in another terminal: starts a run
pnpm test
```

Stop `pnpm dev` while the run sleeps and start it again: the run continues. After ten seconds it waits for approval.
Open the run in the dashboard and complete the event with `{ "approved": true }`.
