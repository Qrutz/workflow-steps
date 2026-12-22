A post for the Temporal community forum (community.temporal.io, category "Show & Tell") and a shorter one for the Temporal Slack.

## Forum

Category: **Show & Tell**. Its description: Temporal-related libraries, tools and apps people have found or built. Checked 2026-12-22. There is no TypeScript SDK category on the forum. Add the `typescript` tag if the forum offers it.

Title:

> workflow-steps: step diagrams of TypeScript workflows, read from the source

Body:

> I built a small tool that reads Temporal TypeScript workflow code and draws each workflow as a flowchart of its steps. It is unofficial and not affiliated with Temporal.
>
> ```sh
> npx workflow-steps src/workflows
> ```
>
> It parses the source. It does not run the workflow, needs no worker or server, and you do not change your code. Out come Mermaid diagrams, or a JSON step graph. It draws activities, child workflows, timers, `condition` waits with both ways out, signal and update handlers, `Promise.all` and `race`, `try`/`catch` as a compensation, `finally`, `patched()` gates, Nexus operations and `continueAsNew`.
>
> [picture: docs/assets/money-transfer.png]
>
> Three uses:
>
> - See what a workflow does before you read it.
> - Commit the diagrams and fail CI when one is stale (`--check`).
> - `workflow-steps diff --base main` says what changed in each workflow, in words and as a picture, and counts the changes that can break replay of open executions unless they are behind `patched()`. There is a GitHub Action that posts this as a pull request comment. This is the output on the bundled example:
>
> ```text
> moneyTransfer  (workflows/money-transfer.ts)
>   + Added branch "Amount over 50000?" after "Amount over 10000 or risk is high?", with 1 new step: "File compliance report".
>   - Removed activity "Receipt to the recipient" (was after "Receipt to the sender", inside the helper "Book it and send receipts").
>   ~ Changed wait "Wait for review": the timeout is now 4 hours (was 2 hours).
>   Replay: 2 step changes alter the commands this workflow sends. None is behind patched().
> ```
>
> What it does not do: it cannot tell you which branch a real run took (the Web UI does that). It does not see arguments, retry policies or what happens inside an activity. Other SDKs are not read. Steps run through an AI SDK plugin or your own wrapper show as `unknown` until you describe the wrapper in a config file. Labels taken from code comments are a guess. Background work that is never awaited is drawn as if it ran in sequence.
>
> I ran it on `samples-typescript` and 18 open-source apps that use the TypeScript SDK. The first round went badly: no crashes, but about half the diagrams I checked by hand were wrong, and wrong without saying so. Saga compensations disappeared, promises held in variables lost their concurrency, `finally` was drawn as a next step, client code that starts a workflow was listed as the workflow. Those cases are now tests and are fixed. A second round on the same repos: no crashes on 19 repositories. Of 155 diagrams checked by hand, 75 were right before the fixes and 102 after, graded by a pass that did not write the fixes. About a third are still wrong somewhere, mostly error paths and hand-built concurrency. The numbers are in docs/field-test.md.
>
> So I am sure there are workflows it still draws wrong. If you try it and a diagram is wrong, the smallest workflow that shows it is the most useful thing you could send me, here or as a GitHub issue.
>
> Code and docs: https://github.com/OWNER/workflow-steps
> npm: https://www.npmjs.com/package/workflow-steps
> Apache-2.0.

## Slack

Invite: https://t.mp/slack (from temporal.io/community). I could not verify the channel names from outside the workspace. Check the channel list: post in a TypeScript SDK channel if there is one, or in a channel for sharing community projects. Do not post the same text in several channels.

> I made an unofficial tool that draws Temporal TypeScript workflows as step diagrams by reading the source. Nothing is run. `npx workflow-steps src/workflows` prints Mermaid. It can also fail CI when committed diagrams are stale, and `diff --base main` says what changed in a workflow, with a count of changes that can break replay. It still gets some workflows wrong, so I am looking for the ones that break it. Details and limits: https://github.com/OWNER/workflow-steps (longer post in the forum's Show & Tell: <link>)
