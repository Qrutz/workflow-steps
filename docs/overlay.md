# Overlay: a run on the graph

`overlay(ir, history)` maps a Temporal event history onto the step graph. It is a contract and a reference function. It draws nothing.

```ts
import { overlay } from "workflow-steps";
const result = overlay(ir, history, { workflow: "moneyTransfer" });
```

`history` is the JSON that `temporal workflow show --workflow-id <id> --output json` prints, or the download from the Web UI: `{ "events": [...] }` or the bare array. Event types may be `EVENT_TYPE_ACTIVITY_TASK_SCHEDULED` or `ActivityTaskScheduled`. Payloads may be base64 or already decoded.

The workflow is chosen by `options.workflow`, else by the history's workflow type, else it is the only workflow in the IR. A history for a workflow the IR does not hold is an error.

## Result

```ts
{
  workflow: "moneyTransfer",
  run: { status: "failed", startedAt, closedAt, failure },
  nodes: {
    "moneyTransfer/activity:deposit#1": { status: "failed", hits: 1, firstAt, lastAt, lastError, match: "unique" }
  },
  handlers: { "moneyTransfer/handler:signal:review": { hits: 1, firstAt, lastAt } },
  unmatched: [ { eventId, eventType, name, reason, candidates } ],
  ignored: 12
}
```

- `nodes` holds only nodes the history touched. A node that is absent either did not run or leaves no event. The overlay does not say which.
- `status` is the status of the most recent time the node ran: `running`, `completed`, `failed`, `timed-out`, `canceled`.
- `hits` counts how many times it ran. A node in a loop or a handler accumulates.
- `match` says how the events were tied to the node. See below.
- `unmatched` lists every step-relevant event that could not be tied to exactly one node, once, at the event that opened it. Its outcome events are not repeated.
- `ignored` counts events that say nothing about a step: workflow tasks, search attribute upserts and the like.

## What maps to what

| Events | Node |
|---|---|
| `ActivityTaskScheduled`, then `Started` / `Completed` / `Failed` / `TimedOut` / `Canceled` | `activity`, by activity type |
| `MarkerRecorded` with `core_local_activity` | `activity` with subtype `local`, by the type in the marker |
| `TimerStarted`, then `TimerFired` / `TimerCanceled` | `timer`, or a `wait` that has a timeout |
| `StartChildWorkflowExecutionInitiated`, then `ChildWorkflowExecution*` | `child`, by workflow type |
| `SignalExternalWorkflowExecutionInitiated`, then `ExternalWorkflowExecutionSignaled` / `...Failed` | `signal`, by signal name |
| `RequestCancelExternalWorkflowExecutionInitiated`, then its outcome | `signal` with subtype `cancel` |
| `MarkerRecorded` with `core_patch` | `marker`, by patch id |
| `WorkflowExecutionSignaled`, `WorkflowExecutionUpdateAccepted` | the handler of that name, in `handlers` |
| `WorkflowExecutionStarted` | the `start` node, and `run.startedAt` |
| `WorkflowExecutionCompleted` / `Failed` / `TimedOut` / `Canceled` / `Terminated` | `run.status` |
| `WorkflowExecutionContinuedAsNew` | the `continue-as-new` node when there is exactly one, and `run.status` |

A `wait` with a timeout reads its timer: fired means the wait timed out, cancelled means what it waited for arrived.

## How an event finds its node

The candidates are the nodes of the right kind with the event's name. Then, in order:

1. **summary**. The event carries a summary (Temporal stores it in `userMetadata.summary`) and exactly one node has that static `summary`, or that id. Exact.
2. A node with a static summary is never a candidate for an event that carries a different one, or none.
3. **unique**. One candidate is left. Exact.
4. **duration** (timers only). One timer has the event's duration as its static `durationMs`, and no timer in the workflow has a computed duration. Exact.
5. **order**. Several candidates are left and every one of them is on the straight line of the workflow: not in a loop, not in an arm of a decision, not in a handler, not in a compensation. Each runs at most once and in source order, so the k-th event is the k-th candidate. Exact.
6. Otherwise the event is unmatched. The reason says how many call sites there are, and `candidates` lists them.

Regions that keep a node on the straight line: `try`, `group`, `scope`, and the arms of a `parallel` or `race` written as an array. A parallel map (`subtype: each`) or a worker pool does not.

When an event has no candidate at all and the workflow has `unknown` nodes, the reason says it may lie behind one of them and `candidates` lists the unknown nodes. It is still unmatched.

## Exact and ambiguous, in plain terms

Exact without any change to your code:

- every activity type, child workflow type and signal name that is called at one place in the workflow, wherever that place is, including inside loops and handlers,
- the same name called at several places when all of them are on the main line,
- timers with distinct static durations.

Ambiguous, and reported as such:

- the same activity called at several places when at least one is in a loop, a branch, a handler or a compensation,
- timers with computed durations, when there is more than one timer,
- two `continueAsNew` call sites.

Not observable at all, because Temporal records no event for them:

- `condition()` without a timeout,
- decisions, and which arm ran,
- loops, and how many times they went round (their steps' `hits` tell you),
- queries.

## Making it exact

**Set a summary per call site.** Temporal records the `summary` option of activities, timers and child workflows in the history. The analyser reads the same string from the source.

```ts
import { withStepSummary } from "workflow-steps/summary";

await charge.executeWithOptions(withStepSummary("Charge the card"), [order]);
await sleep("2 days", withStepSummary("Cooling-off period"));
await executeChild(shipOrder, { args: [order], staticSummary: "Ship the order" });
```

`withStepSummary(summary, options?)` returns the options with `summary` set. It has no dependencies and is safe inside workflow code. A plain `{ summary: "..." }` works just as well. Summaries must be unique within the workflow to be useful. The summary also shows in the Temporal Web UI, which is a reason to write it for people and not as an id.

**Or stamp ids at build time.** A transform over the workflow source, run before bundling, can rewrite each call the analyser found so that it carries its node id, with no change to the code a person reads. The IR has what such a transform needs: every node's `sites` give the call expression's offsets and the helper calls that lead to it, so a call inside a helper that is inlined at two places can be told apart at run time by the path that reached it. The id can travel as the `summary`, in which case this overlay matches it by rule 1, or through an interceptor into the system's own run records. The transform is not part of this package. One exists in the codebase this analyser was extracted from, and it is the reason `sites` is in the IR.

## Limits worth knowing

- Activities started through `scheduleActivity` by a library, and Nexus operations, are not in the graph and land in `unmatched`.
- A history that spans a `continueAsNew` chain is one execution per file. Overlay them one at a time.
- Events from a worker running older code than the analysed source can fail to match. Analyse the commit the worker was built from.
- An adapter's steps (`kind: activity` with an adapter subtype) match by summary only, unless the wrapper schedules an activity whose type equals the node's `name`.
