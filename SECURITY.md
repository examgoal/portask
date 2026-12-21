# Security

## Report a vulnerability

Please don't open a public issue. Use **Report a vulnerability** on the
[Security tab](https://github.com/examgoal/portask/security/advisories/new), which only the maintainers can read.

Say what you found, how to reproduce it and what someone could do with it. You should hear back within a week.

## Supported versions

Fixes go into the newest release. While portask is below 1.0, older minor versions don't get them.

## What portask does and doesn't protect

- Tasks run in **your** AWS account. portask has no server, so your data never passes through one.
- The role that `portask deploy` creates can only reach the app's own functions, their durable state and their logs.
  [Permissions](https://examgoal.github.io/portask/operate/permissions/) lists every action.
- Inputs, step results and errors are recorded in your account for the run's retention period. Don't return secrets from a
  step.
- `portask dev` listens on `127.0.0.1` only, and refuses requests from other websites.
- Packages are published from GitHub Actions without a stored token, with provenance you can check with
  `npm audit signatures`.
