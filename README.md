# workflow-steps

**What does this Temporal workflow actually do?**

`workflow-steps` reads Temporal TypeScript workflow code and draws each workflow as a flowchart of its steps: activities, child workflows, timers, waits, branches, loops, compensations and signal handlers.
It is static analysis. There is no execution, no worker, no mocks, and nothing to change in your code.
Source in, a Mermaid diagram and a JSON step graph out.

<img align="right" width="400" src="docs/assets/money-transfer.png" alt="Temporal workflow diagram of a money transfer: check fraud, wait for a review with a timeout, withdraw, deposit and settle inside a block that is compensated on failure">

```sh
npx workflow-steps src/workflows
```

This workflow, from [`examples/money-transfer`](examples/money-transfer/src/workflows/money-transfer.ts):

<!-- generated: file examples/money-transfer/src/workflows/money-transfer.ts | from="export async function" -->
```ts
export async function moneyTransfer(t: Transfer) {
  let review: Review | undefined;
  setHandler(reviewSignal, (r) => { review = r; });

  const fraud = await checkFraud(t);
  if (t.amount > 10_000 || fraud.risk === "high") {
    await notifySupport(`Review transfer ${t.id}`);
    const ok = await condition(() => !!review, "2 hours");
    if (!ok) throw ApplicationFailure.nonRetryable("No review");
    if (!review!.approved) return "rejected";
  }

  await withdraw(t.from, t.amount, t.id);
  try {
    await deposit(t.to, t.amount, t.id);
    await settle(t); // Book it and send receipts
  } catch (err) {
    // Put the money back
    await refund(t.from, t.amount, t.id);
    await notifySupport(`Refunded transfer ${t.id}`);
    throw err;
  }
  return "completed";
}
```
<!-- /generated -->

becomes the picture on the right. The tool printed [this Mermaid](docs/assets/money-transfer.mmd), and Mermaid drew it.

- The picture shows every branch, including the ones a run would not take.
- `condition` with a timeout is one step with two ways out.
- The `try` is a frame. Its `catch` is the compensation below it.
- `settle` lives in another file. Its three activities are drawn as a group.
- A comment above a call, or after it, names the step.
- Variables, string building and logging are not drawn.

It works on plain Temporal code. Wrapper helpers of your own can hide steps from it: read [what it does not handle](#what-it-does-not-handle) before you trust a diagram.

<!-- FIELD-TEST-NUMBERS: one line with the field-test result goes here, linking to [docs/field-test.md](docs/field-test.md) -->

<br clear="right">

## Install

```sh
npm i -D workflow-steps
npx workflow-steps src/workflows
```

Node 20 or later. Give it files or directories, a repository root is fine. Every exported `async` function that holds at least one Temporal step is drawn as a workflow. `--workflow <name>` picks one.

## 1. Draw a Temporal workflow as a flowchart

Mermaid is the default output. This is how you get a Mermaid diagram from Temporal TypeScript code:

```sh
npx workflow-steps src/workflows
```

<!-- generated: workflow-steps src/workflows | in=main head=12 -->
```text
%% workflow: moneyTransfer
flowchart TD
  n1(["Start"])
  n2["Check fraud"]
  n3{"Amount over 10000 or risk is high?"}
  n4["Notify support"]
  n5{{"Wait for review"}}
  n6(["Fail"])
  n7{"Approved?"}
  n8(["End"])
  n9["Withdraw"]
  subgraph r1["Compensated on failure"]
...
```
<!-- /generated -->

| You want | Run |
|---|---|
| One `.mmd` file per workflow | `npx workflow-steps src/workflows --out docs/workflows` |
| Markdown that GitHub renders | `npx workflow-steps src/workflows --format markdown` |
| A page to open in a browser, with a "Download SVG" button | `npx workflow-steps src/workflows --format html --out site` |
| The step graph as JSON | `npx workflow-steps src/workflows --json` |

The HTML page is the way to get SVG with no extra install. It loads Mermaid from a CDN, so opening it needs network access.

The JSON is the step graph that every other output is made from. Ids are stable: adding a log line or moving code changes none of them.

<!-- generated: workflow-steps src/workflows --json | in=main head=18 -->
```json
{
  "irVersion": "1.0",
  "generator": {
    "name": "workflow-steps",
    "version": "0.1.0"
  },
  "workflows": [
    {
      "name": "moneyTransfer",
      "title": "Move money between two accounts",
      "loc": {
        "file": "src/workflows/money-transfer.ts",
        "line": 15,
        "endLine": 38
      },
      "body": [
        "moneyTransfer/start",
        "moneyTransfer/activity:checkFraud#1",
...
```
<!-- /generated -->

Reference: [docs/cli.md](docs/cli.md) for every option, [docs/ir.md](docs/ir.md) for the JSON.

## 2. Keep the diagrams fresh in CI

Commit the diagrams next to the code. `--check` writes nothing and fails when a committed diagram no longer matches the workflow.

```sh
npx workflow-steps src/workflows --out docs/workflows            # locally, then commit
npx workflow-steps src/workflows --out docs/workflows --check    # in CI
```

After someone edits the workflow and forgets the diagram, the check prints this and exits 1:

<!-- generated: workflow-steps src/workflows --out docs/workflows --check | in=pr stream=stderr exit=1 -->
```text
stale  docs/workflows/moneyTransfer.mmd: changed
1 stale file in docs/workflows. To update, run: npx workflow-steps src/workflows --out docs/workflows
```
<!-- /generated -->

As a GitHub Action:

```yaml
- uses: actions/checkout@v4
- uses: OWNER/workflow-steps@v0
  with:
    mode: check
    paths: src/workflows
    out: docs/workflows
```

Add `--strict` to also fail when a workflow has steps the analyser could not resolve.

## 3. Review a workflow change: a workflow diff in a pull request

<img align="right" width="400" src="docs/assets/money-transfer-diff.png" alt="Workflow diff as a picture: an added branch and step in green, a changed wait in yellow, a removed activity in red with a dashed border">

`diff` says what changed in each workflow between two commits, in words and as a picture. It reads both sides from git. Nothing is checked out.

```sh
npx workflow-steps diff --base main src/workflows
```

<!-- generated: workflow-steps diff --base main src/workflows --no-replay-note | in=pr -->
```text
moneyTransfer  (src/workflows/money-transfer.ts)
  + Added branch "Amount over 50000?" after "Amount over 10000 or risk is high?", with 1 new step: "File compliance report".
  - Removed activity "Receipt to the recipient" (was after "Receipt to the sender", inside the helper "Book it and send receipts").
  ~ Changed wait "Wait for review": the timeout is now 4 hours (was 2 hours).

1 workflow changed.
```
<!-- /generated -->

The picture on the right is `--format mermaid` for the same change ([source](docs/assets/money-transfer-diff.mmd)). Added is green, removed is red and dashed, changed is yellow. Each label also carries `+`, `-` or `~`, so colour is not the only cue.

`--format markdown` is a pull request comment with the sentences and the picture. `--json` is the same as data. `--exit-code` exits 1 when a workflow changed.

By default the output also counts the changes that can break replay of open executions and says how many are behind `patched()`. The example above turns that off with `--no-replay-note`.

To get the comment on every pull request, updated as commits arrive:

```yaml
name: Workflow diff
on: pull_request
permissions:
  contents: read
  pull-requests: write
jobs:
  diff:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: OWNER/workflow-steps@v0
        with:
          paths: src/workflows
```

<!-- RECHECK: the action has been tested locally against a fake GitHub API and has not yet run on GitHub. Remove this sentence after the first real run. -->
The action has been tested locally and has not yet run on GitHub. Details, forks, permissions and other CI systems: [docs/ci.md](docs/ci.md). Ready files: [examples/github](examples/github).

The diff compares steps. It does not see arguments, retry options or a change inside an activity.

<br clear="right">

## For coding agents

If a user asks "what does this workflow do", "visualize a Temporal workflow" or "review this workflow change", run the tool and read its output. [AGENTS.md](AGENTS.md) is the short guide and [llms.txt](llms.txt) the index.

- MCP server on stdio, with the read-only tools `analyse`, `check` and `diff`: `claude mcp add workflow-steps -- npx -y workflow-steps mcp`. Other clients: [docs/mcp.md](docs/mcp.md).
- `--json` on any command makes stdout one JSON document. On failure it is `{ "ok": false, "error": "..." }`.
- stdout is the result and nothing else. Messages for a person go to stderr.
- Exit codes: 0 done, 1 a check failed (stale diagram, `--strict`, `diff --exit-code`), 2 bad usage or unreadable input.
- Output is deterministic. The same input gives the same bytes.

## What is read

| In the code | In the diagram |
|---|---|
| `proxyActivities` / `proxyLocalActivities`, destructured, renamed or used as `acts.charge()` | activity |
| `fn.executeWithOptions({ summary }, [args])` | activity, labelled by the summary |
| `executeChild`, `startChild`, `handle.result()` | child workflow, and a wait for its result |
| `getExternalWorkflowHandle(id).signal / .cancel` | signal to another workflow |
| `sleep` | timer |
| `condition(fn)`, `condition(fn, timeout)`, `await trigger` | wait. With a timeout: two ways out, received and timed out |
| `defineSignal / defineUpdate / defineQuery` with `setHandler` | a "Messages" box beside the flow. A handler that runs steps gets its own frame |
| `continueAsNew` | "Continue as new", with an edge back to the start |
| `Promise.all / allSettled`, `Promise.race / any`, written inline | "In parallel" and "First to finish" frames |
| `CancellationScope.nonCancellable / cancellable / withTimeout` | scope frame |
| `try { steps } catch { steps }` | a frame and its compensation |
| `patched(id)`, `deprecatePatch(id)` | version gate with patched and original arms |
| `if`, `switch`, ternary | decision, only when an arm holds a step or ends the run |
| `for`, `while`, `.map`, `.forEach` with steps inside | loop frame, never unrolled |
| a helper function that holds steps, in this file or another | inlined where it is called, as a group |
| `acts[name]()`, a helper in a file that cannot be read | `unknown`, drawn with a dashed border and a `?`, with a reason and a source location |

A box is a step. Arithmetic, logging and `if (x) throw` are not drawn. A decision is drawn only where it changes which steps run.

**Labels** come from, in this order: the call's Temporal `summary` option, a one-line comment above the statement or after it, the identifier (`chargeCustomer` reads "Charge customer", `sleep("2 days")` reads "Wait 2 days").

**Wrapper SDKs.** If your team wraps Temporal in its own SDK, describe the wrapper in a config file and pass `--config`. Rules map a call to a step kind and a label. See [docs/adapters.md](docs/adapters.md).

**Path aliases.** `--project tsconfig.json` follows tsconfig `paths` when a helper is imported through an alias.

## Library

```ts
import { analyseSource, toMermaid, diffIR } from "workflow-steps";        // pure, runs in a browser
import { analyseFiles } from "workflow-steps/node";                       // reads from disk

const ir = analyseFiles({ paths: ["src/workflows"] });
console.log(toMermaid(ir.workflows[0]));
```

- ESM only. `import` works on Node 20 and later. `require("workflow-steps")` works on Node 20.19 and later and on 22.12 and later. On older Node, use `await import("workflow-steps")` from CommonJS.
- It parses with the TypeScript compiler API and depends on `typescript` `>=5.0.0 <7`. A project on TypeScript 7 still works: the package manager installs a second copy for this tool.
- Tested from the packed tarball with npm and pnpm on Node 20 and 22. More in [docs/install-notes.md](docs/install-notes.md).
- `overlay(ir, history)` maps the event history of one real run onto the step graph, and reports the events it cannot place instead of guessing. See [docs/overlay.md](docs/overlay.md).

## What it does not handle

By design:

- It does not run workflow code and does not mock activities. It cannot tell you which branch a real run took.
- TypeScript only. Workflows written with other Temporal SDKs are not read. In a directory, `.js` files are skipped.
- It does not use the type checker. A step reached only through a class method, an object method or a dynamic `import()` is not followed.
- It does not see arguments, retry policies, timeouts of activities, or anything inside an activity.
- Nexus operations and `setTimeout` are not drawn.
- Workflows that do their work through an agent or AI SDK plugin need an adapter config. Without one they are not drawn.
- It does not lay out or render. Mermaid does that. `--format html` loads Mermaid in your browser.

Known gaps on real code. In a field test on public repositories, these patterns gave a wrong or incomplete diagram, usually with no warning. They are being fixed, and this list will be updated.

<!-- RECHECK: every item below is on the analyser fix list. Remove or reword each one after the fix lands and the field test is run again. -->
- <!-- RECHECK --> Steps inside a callback passed to a helper are dropped: `withRetry(() => charge())`, lock and concurrency wrappers, `tool({ execute })`. The helper's own steps are drawn and the wrapped one is missing.
- <!-- RECHECK --> Activities handed to a helper as a parameter, or created by a factory function, are dropped.
- <!-- RECHECK --> A `return` inside an inlined helper or a `.map` callback is drawn as the end of the whole workflow. A `break` can leave the step after the loop with no edge into it.
- <!-- RECHECK --> `try / finally` is drawn as a plain sequence. A `catch` that recovers and continues can be drawn as a dead end.
- <!-- RECHECK --> Promises started first and joined later (`const p = act(); ... await Promise.all([p, q])`) are drawn as a sequence, not as parallel.
- <!-- RECHECK --> A step behind `&&`, `||` or `??`, or a helper awaited inside an `if` condition, can be drawn as unconditional or missed.
- <!-- RECHECK --> `condition(allHandlersFinished)` written without an arrow function is dropped.
- <!-- RECHECK --> Workflow detection: a file that only re-exports workflows (the usual `workflowsPath` barrel) finds nothing, so point the tool at the directory. Client code that starts a workflow, and other exported async functions next to the workflows, can be listed as workflows.
- <!-- RECHECK --> Labels: any one-line comment above a step becomes its label, also a developer note. `//` inside a string argument (a URL) is read as a comment.

When no workflow is found, the exit code is 0 unless `--check` or `--strict` is given. `--strict` only catches what the analyser knows it missed: a step that was dropped silently does not fail it.

If a diagram is wrong, an issue with the smallest workflow that shows it is the most useful report.

## Other ways to see a Temporal workflow

Each of these answers a different question.

- **Temporal Web UI.** Its timeline and event history show what one execution did, after it ran, with real inputs, durations and failures. It does not show the branches that run did not take. `workflow-steps` shows the shape of the code before anything runs, and knows nothing about any run.
- **Running the workflow with mocked activities.** [Temporalio.Graphs](https://github.com/oleg-shilo/Temporalio.Graphs) for .NET and its TypeScript port [temporalio-graphs](https://github.com/mavdi/temporalio-graphs) run the workflow with an interceptor, try the combinations of the decisions you mark, and write Mermaid. That follows any code the runtime can run, wrappers included. It needs the decisions to be marked in the workflow code.
- **Drawing from event history.** [temporal-diagram-generator](https://github.com/jonymusky/temporal-diagram-generator) turns the history of a run into a Mermaid sequence diagram. [temporal-flow-web](https://github.com/itaisoudry/temporal-flow-web) shows running executions as an interactive graph.
- **A DSL or visual builder.** When the diagram is the source, it is exact by construction. Authorship moves out of plain code.

`workflow-steps` reads the program as written and needs no changes to it. The price is that some things cannot be known statically. Those are drawn as `unknown`, or listed above as gaps.

## Notice

This project is not affiliated with, endorsed by, or sponsored by Temporal Technologies, Inc. "Temporal" is their trademark and is used here only to say what the tool reads.

## Licence

Apache-2.0. See [LICENSE](LICENSE). Changes: [CHANGELOG.md](CHANGELOG.md).
