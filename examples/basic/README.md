# Basic example

An onboarding flow that sleeps, waits for a manager and welcomes a user in parallel, a scheduled report, and functions: endpoints, a
topic with two subscribers, a queue, and a function that your app calls.

From the repository's root:

```sh
pnpm install && pnpm build
cd examples/basic
pnpm dev      # open http://127.0.0.1:4400
pnpm client   # in another terminal: starts a run
pnpm test
```

Sign someone up through the endpoint, and watch the task, the subscribers and the queue in the dashboard:

```sh
curl -X POST http://127.0.0.1:4401/signups -H 'content-type: application/json' -d '{"userId":"u1"}'
```

Stop `pnpm dev` while the run sleeps and start it again: the run continues. After ten seconds it waits for approval.
Open the run in the dashboard and complete the event with `{ "approved": true }`.
