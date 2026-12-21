---
title: Wait for another service
description: Start a job elsewhere and check on it until it is done.
sidebar:
  order: 4
---

Some services tell you when a job is done only if you ask. Sleep between the questions, so nothing runs in the meantime:

```ts title="src/tasks/transcribe.ts"
import { task } from "portask"
import { z } from "zod"
import { transcripts } from "../lib/transcripts"

export const transcribe = task({
  id: "transcribe",
  input: z.object({ audioUrl: z.url() }),
  maxDuration: "6h",
  run: async ({ audioUrl }, ctx) => {
    const jobId = await ctx.step("start", ({ idempotencyKey }) => transcripts.start(audioUrl, idempotencyKey))

    while (true) {
      const job = await ctx.step("check", () => transcripts.get(jobId))
      if (job.state === "done") return { textUrl: job.textUrl }
      if (job.state === "failed") throw new Error(`The transcription failed: ${job.reason}`)
      await ctx.sleep("wait", "1m")
    }
  },
})
```

```ts title="src/lib/transcripts.ts"
type Job = { state: "working" } | { state: "done"; textUrl: string } | { state: "failed"; reason: string }

export declare const transcripts: {
  start(audioUrl: string, idempotencyKey: string): Promise<string>
  get(jobId: string): Promise<Job>
}
```

`maxDuration` ends the loop if the job never finishes. Each round takes two operations, so checking every minute for six
hours uses 720 of the 30,000 a run may have.

If the service can call you back, wait for an [event](/portask/write/waiting/#events) instead. Pass the token along when you
start the job, and complete the event in your webhook handler.
