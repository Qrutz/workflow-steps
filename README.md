# workflow-steps

Reads Temporal TypeScript workflow code and draws each workflow as a diagram of its steps: activities, child workflows, timers, waits, branches, loops, compensations and handlers.
It parses the source. It does not run it, mock it, or ask you to restructure it.
The result is a documented JSON step graph with stable ids, plus Mermaid, a CLI for CI, and a function that lays a real run's event history over the graph.

Status: 0.1, not yet published to npm. TypeScript only.

## What it produces

This workflow, from [`test/fixtures/temporal/money-transfer.ts`](test/fixtures/temporal/money-transfer.ts):

```ts
export async function moneyTransfer(details: TransferDetails): Promise<string> {
  setHandler(stateQuery, () => state);
  setHandler(reviewSignal, (r) => { review = r; });

  const fraud = await checkFraud(details);

  if (details.amount > REVIEW_THRESHOLD || fraud.risk === "high") {
    await notifySupport(`Review needed: ${summary}`);
    const answered = await condition(() => review !== undefined, REVIEW_WINDOW);
    if (!answered) throw ApplicationFailure.nonRetryable("No reviewer answered in time", "ReviewExpired");
    if (!review!.approved) return "rejected";
  }

  await withdraw(details.from, details.amount, details.transferId);

  try {
    await deposit(details.to, details.amount, details.transferId);
    await settle(details);              // a helper in another file, three activities
  } catch (err) {
    // Put the money back
    await refund(details.from, details.amount, details.transferId);
    await notifySupport(`Transfer ${details.transferId} was refunded`);
    throw err;
  }
  return "completed";
}
```

becomes this. It is the output of `workflow-steps test/fixtures/temporal --workflow moneyTransfer --format mermaid`, and a test keeps this block equal to it:

```mermaid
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
    n10["Deposit"]
    subgraph r2["Settle"]
      n11["Record ledger entry"]
      n12["Receipt to the sender"]
      n13["Receipt to the recipient"]
    end
  end
  subgraph r3["If a step fails"]
    n14["Put the money back"]
    n15["Notify support"]
  end
  subgraph msgs["Messages"]
    h1(["query state"])
    h2(["signal review"])
  end
  n1 --> n2
  n2 --> n3
  n3 -->|"yes"| n4
  n3 -->|"no"| n9
  n4 --> n5
  n5 -->|"timed out"| n6
  n5 -->|"received"| n7
  n7 -->|"no"| n8
  n7 -->|"yes"| n9
  n9 --> n10
  n10 --> n11
  n11 --> n12
  n12 --> n13
  n14 --> n15
  r1 -.->|"on failure"| r3
```

Things to notice. State assignments and string building are not drawn. The `condition` with a timeout is one node with two ways out. The `try` is a frame, and its `catch` is a compensation beside it. `settle` lives in `shared/receipts.ts`, was followed through an `index.ts` re-export, and shows as a group. The two receipts are labelled by the comments above them.

## Install and run

```sh
npm install --save-dev workflow-steps
npx workflow-steps src/workflows --format mermaid --out docs/workflows
npx workflow-steps src/workflows --format json > steps.json
npx workflow-steps src/workflows --check
npx workflow-steps diff steps.main.json steps.json --format markdown
```

Give it files or a directory. Every exported `async` function that holds at least one step is a workflow. Exported helpers that a workflow calls, and files of activities, are not. `--workflow name` picks explicitly.

| Option | Meaning |
|---|---|
| `--format json\|mermaid\|markdown` | Output. Default `json`. `markdown` is a fenced Mermaid block per workflow. |
| `--out <dir>` | One file per workflow instead of stdout. |
| `--workflow <name>` | Only this function. Repeatable. |
| `--project <tsconfig.json>` | Follow tsconfig `paths` aliases when resolving helpers. |
| `--config <file>` | Adapter rules for a wrapper SDK. `.json`, `.js`, `.mjs` or `.ts`. |
| `--direction TD\|LR`, `--details` | Mermaid layout direction, and a second line per node. |
| `--check` | Exit 1 if any workflow has `unknown` nodes. `--max-unknown n`, `--max-unlabeled n` tune it. |
| `diff a.json b.json` | Steps added, removed and changed between two graphs. `--exit-code` fails on a difference. |

## What is read

| In the code | In the graph |
|---|---|
| `proxyActivities` / `proxyLocalActivities`, destructured, renamed, aliased or used as `acts.charge()` | `activity`, named by the activity |
| `fn.executeWithOptions({ summary }, [args])` | the same, labelled by the summary |
| `executeChild`, `startChild`, `handle.result()` | `child`, and a `wait` for its result |
| `getExternalWorkflowHandle(id).signal / .cancel`, `childHandle.signal` | `signal` |
| `sleep` | `timer` |
| `condition(fn)`, `condition(fn, timeout)` | `wait`. With a timeout: two arms, received and timed out |
| `new Trigger()` then `await trigger` | `wait` |
| `defineSignal / defineUpdate / defineQuery` + `setHandler` | a handler band beside the flow. A handler that runs steps gets its own region |
| `continueAsNew` | `continue-as-new`, with a loop-back edge to the start |
| `Promise.all / allSettled` | `parallel` region |
| `Promise.race / any` | `race` region |
| `CancellationScope.nonCancellable / cancellable / withTimeout / run` | `scope` region |
| `try { steps } catch { steps }` | `try` region and its `compensation` (on-error, or on-cancel when the catch only lets a cancellation through) |
| `patched(id)`, `deprecatePatch(id)` | `marker`. `if (patched(..))` has patched and original arms |
| `if`, `switch`, ternary | `decision`, but only when an arm holds a step or ends the run |
| `for`, `while`, `.map`, `.forEach` with steps inside | `loop` region. Never unrolled |
| a helper function that holds steps, in this file or another | inlined where it is called. Several steps become a `group` |
| `acts[name]()`, a helper in a file that cannot be read, a computed handler name | `unknown`, with a reason and a source location |

The rules behind this are few:

- A node is a step. Arithmetic, string building, logging and `if (x) throw` are not drawn.
- A decision exists only where it changes which steps run.
- Regions, never path enumeration. A loop is one frame. A branch is arms.
- When something cannot be resolved from the source, it is drawn as `unknown`. Nothing is guessed.

## Labels

In this order:

1. The call's Temporal `summary` option (`summary` or `staticSummary`).
2. A one-line comment directly above the statement, or trailing on its line. `// @step Charge the card` works at any length.
3. Derived from the identifier: `chargeCustomer` reads "Charge customer", `sleep("2 days")` reads "Wait 2 days", `if (order.total > 100)` reads "Total over 100?".

Each node records which of these it used in `labelSource`.

## Wrapper SDKs: adapters

If your team wraps Temporal in its own SDK, describe the wrapper in a config file instead of forking the tool.

```json
{
  "temporalModules": ["@acme/workflow"],
  "rules": [
    { "match": { "import": "@acme/workflow", "name": "actions.*" }, "kind": "activity", "label": [{ "arg": 1 }, { "member": "words" }] },
    { "match": { "callee": "humanApproval" }, "kind": "wait", "subtype": "approval", "label": { "arg": 0 }, "arms": { "truthy": "approved", "falsy": "rejected" } },
    { "match": { "import": "@acme/workflow", "name": "metrics.*" }, "ignore": true }
  ]
}
```

`match.name` is the callee as a dotted path of imported names, so an import alias does not break it. `*` is one segment, `**` any number, `a|b` alternatives. `match.callee` matches the callee as written and skips the import check. `temporalModules` lists modules that re-export Temporal's own API. A `.ts` or `.js` config can add a `build` function per rule to compute labels from arguments. [`examples/rhetra.config.ts`](examples/rhetra.config.ts) is a full adapter for a real wrapper SDK, and [`docs/adapters.md`](docs/adapters.md) is the reference.

## The IR

One JSON document. [`docs/ir.md`](docs/ir.md) is the reference and [`schema/ir.schema.json`](schema/ir.schema.json) the schema.

```
irVersion, generator, diagnostics
workflows[]
  name, title, loc
  body[]        ordered ids of the top-level nodes and regions
  nodes[]       id, kind, subtype, label, labelSource, detail, name, summary, durationMs, arms[], unknown, region, loc, sites[]
  regions[]     id, kind, subtype, label, parent, children[], of, loc
  edges[]       id, from, to, arm, label, kind (flow | loop-back)
  handlers[]    id, kind (signal | query | update), name, region, unknown, loc
```

Node kinds: `start`, `activity`, `child`, `timer`, `wait`, `signal`, `decision`, `marker`, `continue-as-new`, `end`, `unknown`.
Region kinds: `arm`, `loop`, `parallel`, `race`, `try`, `compensation`, `scope`, `handler`, `group`.

Ids are structural. A named step is `<workflow>/<kind>:<name>#<n>`, for example `moneyTransfer/activity:withdraw#1`. Structure is a path, for example `moneyTransfer/decision#1:yes/wait#1`. Adding a log line, moving code, or renaming a variable changes no id. Inserting a step adds one id. The exact guarantees and their limits are in `docs/ir.md`.

The IR has no positions or sizes. Layout belongs to whatever draws it.

## Overlay: a run on the graph

```ts
import { overlay } from "workflow-steps";
import history from "./history.json"; // temporal workflow show --workflow-id X --output json

const run = overlay(ir, history);
run.nodes["moneyTransfer/activity:deposit#1"];
// { status: "failed", hits: 1, firstAt, lastAt, lastError: "Account closed", match: "unique" }
run.unmatched;
// [{ eventId: "11", eventType: "ActivityTaskScheduled", name: "notifySupport",
//    reason: "2 call sites are activity notifySupport and no summary tells them apart", candidates: [..] }]
```

An event is tied to a node only when one node can have produced it:

- the event carries a summary and one node has that summary,
- or one node in the workflow has that activity type, child workflow type or signal name,
- or one timer has that static duration,
- or the candidates all sit on the straight line of the workflow, where the k-th event can only be the k-th node.

Everything else goes to `unmatched` with the reason and the candidate ids. It is never assigned by best effort.

The honest limits:

- The same activity called at several places, one of them in a loop or a branch, without summaries, is ambiguous. Temporal's history does not record the call site.
- `condition()` without a timeout, decisions and loops leave no event. They have no status.
- Which arm of a decision ran is not reported. It can often be inferred from the steps that did run. This function does not infer it.

To make matching exact, give each call site its own summary. Temporal records it and the analyser reads the same string:

```ts
import { withStepSummary } from "workflow-steps/summary"; // no dependencies, safe in workflow code

await charge.executeWithOptions(withStepSummary("Charge the card"), [order]);
await sleep("2 days", withStepSummary("Cooling-off period"));
```

A build-time transform that stamps every call with its node id does the same without touching the source. The IR carries the call-site offsets for that (`sites`). The transform itself is not part of this package. See [`docs/overlay.md`](docs/overlay.md).

## Library

```ts
import { analyseSource, toMermaid, overlay, diffIR, check } from "workflow-steps";   // pure: no file system
import { analyseFiles, loadConfig } from "workflow-steps/node";                      // disk, tsconfig paths

const ir = analyseFiles({ paths: ["src/workflows"], project: "tsconfig.json" });
const text = toMermaid(ir.workflows[0], { direction: "LR" });
```

`analyseSource(code, { files })` takes strings, so it runs in a browser or an editor extension. Types for the IR, the config and the overlay result are exported.

## What it does not do

- It does not execute workflow code, and it does not mock activities. There is no worker and no server.
- It does not edit code or round-trip a diagram back to source.
- It reads TypeScript only. Other Temporal SDKs are out of scope.
- It does not use the type checker. A step reached only through a class method, an object method, a dynamic `import()`, or a function received as a parameter is not followed.
- It does not draw a layout. Mermaid lays out the Mermaid output. A viewer for the IR is separate work.

## Other approaches

There are three other ways to get a workflow diagram, and each answers a different question. Running the workflow against mocked activities records the paths that the mocks exercise. That works without parsing and needs someone to enumerate the decisions. Declaring the workflow in a DSL or a visual builder gives an exact diagram of what the DSL can say, and moves authorship out of plain code. A run timeline, as in the Temporal Web UI, shows precisely what one execution did, and says nothing about the branches it did not take. This tool reads the program as written, shows every branch at step level, and accepts that some things cannot be known statically. It marks those instead of drawing them.

## Notice

This project is not affiliated with, endorsed by, or sponsored by Temporal Technologies, Inc. "Temporal" is their trademark and is used here only to say what the tool reads.

## Licence

Apache-2.0. See [LICENSE](LICENSE).
