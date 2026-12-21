---
title: Deploy from CI
description: Deploy tasks from GitHub Actions without storing AWS keys.
---

`portask deploy` runs in any pipeline that has AWS credentials. This workflow for GitHub Actions uses short-lived ones, so
there is no key to store or to leak.

## Let GitHub sign in to AWS

Follow [GitHub's guide](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws) once
to add GitHub as an identity provider and to create a role. Give the role the
[deploy policy](/portask/operate/permissions/#to-deploy), and allow only your repository and branch to use it.

## Add the workflow

```yaml title=".github/workflows/deploy.yml"
name: Deploy tasks

on:
  push:
    branches: [main]

permissions:
  contents: read
  id-token: write # signs in to AWS

concurrency: deploy-tasks # one deploy at a time

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - run: npm test
      - uses: aws-actions/configure-aws-credentials@v6
        with:
          role-to-assume: arn:aws:iam::123456789012:role/github-deploy
          aws-region: eu-west-1
      - run: npx portask deploy --stage prod
        env:
          DATABASE_URL: ${{ secrets.DATABASE_URL }}
```

Every variable that `env` in `portask.config.ts` lists has to be set in the deploy step. A deploy stops before changing
anything if one is missing.

## Good to know

- `--prune` asks before it deletes tasks. In a pipeline, add `--yes`, or keep pruning a manual step.
- `portask deploy` exits with a code other than 0 if anything fails, so the job fails too.
- For a preview per pull request, deploy to a stage such as `pr-42`, and run `portask destroy --stage pr-42 --yes` when the
  pull request closes.
- Deploy your tasks before the app that triggers them when you add a task or change an input.
