# workflow-steps

**What does this Temporal workflow actually do?**

`workflow-steps` reads Temporal TypeScript workflow code and draws each workflow as a flowchart of its steps: activities, child workflows, timers, waits, branches, loops, compensations and signal handlers.
It is static analysis. There is no execution, no worker, no mocks, and nothing to change in your code.
Source in, a Mermaid diagram and a JSON step graph out.

<img align="right" width="360" src="docs/assets/money-transfer.png" alt="Temporal workflow diagram of a money transfer: check fraud, wait for a review with a timeout, withdraw, deposit and settle inside a block that is compensated on failure">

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
    if (!ok) throw new ApplicationFailure("No review");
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

- Every branch is there, including the ones a run would not take. `condition` with a timeout is one step with two ways out.
- A frame labelled `For each ...`, `While ...` or `Repeat` is a loop. Its steps run again on each pass. It is drawn once.
- A frame joined to the block above it by a dashed `on failure` edge is a compensation. It runs when a step in that block fails. Here the `try` is the block and its `catch` the compensation.
- `settle` lives in another file. Its three activities are drawn as a group.
- A comment above a call, or after it, names the step. Variables and logging are not drawn.

What it cannot follow it draws as an `unknown` step with a reason. It does not guess. The limits are listed under [what it does not handle](#what-it-does-not-handle).

Tested on Temporal's samples and 18 open-source apps. It never crashed and it finds the workflows. About two in three hand-checked diagrams were fully right; the rest were wrong somewhere, mostly in error paths and hand-built concurrency. The numbers: [docs/field-test.md](docs/field-test.md).

<br clear="right">

## Install

```sh
npm i -D workflow-steps
npx workflow-steps src/workflows
```

Not on npm yet: until it is, use `npm i -D github:Qrutz/workflow-steps` (the `npx workflow-steps` commands then work as written). Node 20 or later. Give it files or directories. A repository root is fine: client, worker, activity and test files are left out, and barrel files are followed. Every exported function that holds at least one Temporal step is a workflow. `--workflow <name>` picks one. The exact rule: [docs/detection.md](docs/detection.md).

## 1. Draw a Temporal workflow as a flowchart

Mermaid is the default output. This is how you get a Mermaid diagram from Temporal TypeScript code:

```sh
npx workflow-steps src/workflows
```

With several workflows, stdout is one flowchart after another, not one Mermaid document, and stderr says so: use `--workflow <name>`, `--out <dir>` or `--format markdown`.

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

<!-- generated: workflow-steps src/workflows --json | in=main head=10 -->
```json
{
  "irVersion": "1.2",
  "generator": {
    "name": "workflow-steps",
    "version": "0.1.0"
  },
  "workflows": [
    {
      "name": "moneyTransfer",
      "title": "Move money between two accounts",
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

Add `--strict` to also fail when a workflow has steps the analyser could not resolve. In GitHub Actions, one step after `actions/checkout` is enough:

```yaml
- run: npx --yes workflow-steps@0.1.0 src/workflows --out docs/workflows --check
```

Pin the version, in CI and in your `devDependencies`, so the files you write locally and the files CI expects are the same bytes. Or use the GitHub Action:

```yaml
- uses: Qrutz/workflow-steps@v0
  with:
    mode: check
    paths: src/workflows
    out: docs/workflows
```

## 3. Review a workflow change: a workflow diff in a pull request

<img align="right" width="360" src="docs/assets/money-transfer-diff.png" alt="Workflow diff as a picture: an added branch and step in green, a changed wait in yellow, a removed activity in red with a dashed border">

`diff` says what changed in each workflow between two commits, in words and as a picture. Run it inside the git repository. It reads both sides from git objects, and nothing is checked out. A partial clone needs the old side's blobs fetched first ([docs/ci.md](docs/ci.md#the-base-commit)).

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

The picture on the right is `--format mermaid` for the same change ([source](docs/assets/money-transfer-diff.mmd)). Added is green, removed is red and dashed, changed is yellow, moved is blue. Each label also carries `+`, `-`, `~` or `>`, so colour is not the only cue.

`--format markdown` is a pull request comment with the sentences and the picture. `--json` is the same as data. `--exit-code` exits 1 when a workflow changed. By default the output also counts the changes that can break replay of open executions and says how many are behind `patched()`. The example above turns that off with `--no-replay-note`.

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
      - uses: Qrutz/workflow-steps@v0
        with:
          paths: src/workflows
```

Details, forks, permissions and other CI systems: [docs/ci.md](docs/ci.md). Ready files: [examples/github](examples/github).

<br clear="right">

## For coding agents

If a user asks "what does this workflow do", "visualize a Temporal workflow" or "review this workflow change", run the tool and read its output. [AGENTS.md](AGENTS.md) is the short guide and [llms.txt](llms.txt) the index.

- MCP server on stdio, with the read-only tools `analyse`, `check` and `diff`: `claude mcp add workflow-steps -- npx -y workflow-steps mcp`. Other clients: [docs/mcp.md](docs/mcp.md).
- `--json` on any command makes stdout one JSON document. On failure it is `{ "ok": false, "error": "..." }`.
- stdout is the result and nothing else. Messages for a person go to stderr. The same input gives the same bytes.
- Exit codes: 0 done, 1 a check failed (stale diagram, `--strict`, `diff --exit-code`), 2 bad usage or unreadable input.

## What is read

| In the code | In the diagram |
|---|---|
| `proxyActivities` / `proxyLocalActivities`, destructured, renamed, used as `acts.charge()`, passed to a helper or made by a factory | activity |
| `fn.executeWithOptions({ summary }, [args])` | activity, labelled by the summary |
| `executeChild`, `startChild`, `handle.result()` | child workflow, and a wait for its result |
| Nexus `executeOperation`, `startOperation` | activity with subtype `nexus` |
| `getExternalWorkflowHandle(id).signal / .cancel` | signal to another workflow |
| `sleep`, `setTimeout` | timer |
| `condition(fn)`, `condition(fn, timeout)`, `await trigger` | wait. With a timeout: two ways out, received and timed out |
| `defineSignal / defineUpdate / defineQuery` with `setHandler` | a "Messages" box beside the flow. A handler that runs steps gets its own frame |
| `continueAsNew` | "Continue as new", with an edge back to the start |
| `Promise.all / allSettled`, `Promise.race / any`, inline or over promises held in variables | "In parallel" and "First to finish" frames |
| `CancellationScope.nonCancellable / cancellable / withTimeout` | scope frame |
| `try { steps } catch { steps }`, `.catch(...)`, a list of compensations | a frame and its compensation |
| `finally` | a frame "Always, also on failure" |
| `patched(id)`, `deprecatePatch(id)` | version gate with patched and original arms |
| `if`, `switch`, ternary, `a && await b()`, `x ?? await y()` | decision, only when an arm holds a step or ends the run |
| `for`, `while`, `.map`, `.forEach` with steps inside | loop frame, never unrolled |
| a helper that holds steps, in this file or another, also a class or object method that can be resolved | inlined where it is called, as a group |
| a callback handed to a helper: `retry(() => charge())` | followed. The step is drawn inside the helper's own steps |
| `acts[name]()`, an awaited call into a package, a helper that cannot be read | `unknown`: a dashed box with a `?`, a reason and a source location |

A box is a step. Arithmetic, logging and `if (x) throw` are not drawn. A decision is drawn only where it changes which steps run.

**Labels** come from, in this order: the call's Temporal `summary` option, a short comment above the statement or after it, the identifier (`chargeCustomer` reads "Charge customer", `sleep("2 days")` reads "Wait 2 days"). Reading comments is a heuristic: one that reads like a note to a developer is skipped, and a note can still become a label. To set a label for sure, write `// @step Charge the card` above the call.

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
- It parses with the TypeScript compiler API and depends on `typescript` `>=5.0.0 <7`. A project on TypeScript 7 still works: the package manager installs a second copy for this tool. Tested from the packed tarball with npm and pnpm on Node 20 and 22: [docs/install-notes.md](docs/install-notes.md).
- `overlay(ir, history)` maps the event history of one real run onto the step graph, and reports the events it cannot place instead of guessing. See [docs/overlay.md](docs/overlay.md).

## What it does not handle

By design:

- It does not run workflow code and does not mock activities. It cannot tell you which branch a real run took. It does not render: Mermaid does.
- TypeScript and JavaScript only. Workflows written with other Temporal SDKs are not read.
- It does not use the type checker. It follows calls by reading imports and declarations. A call it cannot follow becomes an `unknown` step. It is not dropped.
- It does not see arguments, retry policies, activity timeouts, or anything inside an activity.

Not handled yet:

- A third-party layer that runs the steps for you (an AI SDK plugin, an agent framework) is an `unknown` step until you describe it in an [adapter config](docs/adapters.md). When all the work of a workflow goes through such a layer, the workflow may not be listed, and a message says so.
- Concurrency built by hand can be drawn as a sequence or a plain loop: promises pushed to a list under conditions, a hand-written worker pool, several spread lists inside one `Promise.all`.
- Some exits are drawn wrong: `break` to a label from inside a `switch`, and a retry loop whose `catch` rethrows only on some condition. A guard at the top of a flow, `if (!x) throw`, is not drawn; a throw anywhere else is a "Fail" end.
- A few things can still be dropped with no `unknown` step: a wait behind an optional object (`wake?.wait()`), `patched()` passed as an argument, a variable that is assigned in more than one place and then called.
- Workflows exported with CommonJS `module.exports` are not found. Helper calls nested more than 16 deep become `unknown` steps (`maxDepth` in the config).
- The diff compares steps. A change in arguments or inside an activity is not a difference.

When no workflow is found, the exit code is 0 unless `--check` or `--strict` is given. `--strict` fails on `unknown` steps. It cannot fail on a step the analyser did not see at all.

If a diagram is wrong, an issue with the smallest workflow that shows it is the most useful report.

## Other ways to see a Temporal workflow

- **Temporal Web UI.** Its timeline and event history show what one execution did, after it ran, with real inputs, durations and failures. It does not show the branches that run did not take. `workflow-steps` shows the shape of the code before anything runs, and knows nothing about any run.
- **Running the workflow with mocked activities.** [Temporalio.Graphs](https://github.com/oleg-shilo/Temporalio.Graphs) for .NET and its TypeScript port [temporalio-graphs](https://github.com/mavdi/temporalio-graphs) run the workflow with an interceptor, try the combinations of the decisions you mark, and write Mermaid. That follows any code the runtime can run, wrappers included. It needs the decisions to be marked in the workflow code.
- **Drawing from event history.** [temporal-diagram-generator](https://github.com/jonymusky/temporal-diagram-generator) turns the history of a run into a Mermaid sequence diagram. [temporal-flow-web](https://github.com/itaisoudry/temporal-flow-web) shows running executions as an interactive graph.
- **A DSL or visual builder.** When the diagram is the source, it is exact by construction. Authorship moves out of plain code.

`workflow-steps` reads the program as written and needs no changes to it. The price is that some things cannot be known statically. Those are drawn as `unknown`, or listed above.

## Notice

This project is not affiliated with, endorsed by, or sponsored by Temporal Technologies, Inc. "Temporal" is their trademark and is used here only to say what the tool reads.

## Licence

Apache-2.0. See [LICENSE](LICENSE). Changes: [CHANGELOG.md](CHANGELOG.md).
