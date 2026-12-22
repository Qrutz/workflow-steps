The Show HN submission (news.ycombinator.com/submit): title options, the URL, and the author's first comment.

## Title (pick one, all under 80 characters)

1. `Show HN: Workflow-steps, step diagrams of Temporal workflows read from source` (77)
2. `Show HN: Static step diagrams and PR diffs for Temporal TypeScript workflows` (76)
3. `Show HN: Draw Temporal TypeScript workflows as flowcharts without running them` (78)

URL: `https://github.com/OWNER/workflow-steps`

HN rules (news.ycombinator.com/showhn.html, read 2026-12-22): something people can try without a signup, you are there to answer, no asking friends to upvote. Post on a weekday morning, US time, and stay for the first hours.

## First comment (about 230 words)

> The question this answers is "what does this Temporal workflow actually do", when the answer is spread over helpers in several files.
>
> workflow-steps parses Temporal TypeScript workflow code and draws each workflow as a flowchart: activities, child workflows, timers, waits with timeouts, handlers, parallel and race, compensations, patched() gates. Mermaid or JSON out. `npx workflow-steps src/workflows` is the whole setup. There is also a stale-diagram check for CI, a `diff` between two commits that counts changes which can break replay, a GitHub Action and an MCP server.
>
> Why static analysis: it shows every branch, including the ones no test run takes, and needs no worker, no mocks and no change to the code. The price is that it cannot follow everything. What it cannot follow it should draw as an `unknown` step with a reason.
>
> "Should" is the lesson. I ran the first version on samples-typescript and 18 open-source apps. No crashes, but about half the diagrams I checked by hand were wrong, and almost never marked unknown. Real code hides steps in retry wrappers, injected activities, promises held in variables, `finally`, early returns inside helpers. Each of those cases became a test and was fixed. A second round: no crashes on 19 repositories. Of 155 diagrams checked by hand, 75 were right before the fixes and 102 after, graded by a pass that did not write the fixes. About a third are still wrong somewhere, mostly error paths and hand-built concurrency. The numbers are in docs/field-test.md.
>
> Limits: TypeScript only. No arguments, retry policies or activity internals. AI SDK plugins and custom wrappers need a small config. It says nothing about real runs.
>
> What I would like: a workflow it draws wrong.
