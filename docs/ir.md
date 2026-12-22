# The step graph (IR)

One JSON document per analysis. It is the only thing the outputs read: Mermaid, the diff, the check and the overlay all work from it, and so can your own renderer.

- Schema: [`schema/ir.schema.json`](../schema/ir.schema.json) (JSON Schema draft-07).
- Types: `StepsIR`, `Workflow`, `StepNode`, `Region`, `Edge`, `Handler` from `workflow-steps`.
- Version: `irVersion`, currently `"1.2"`. 1.1 added the `opaque-call` unknown code and the subtypes marked "1.1" below. 1.2 added loop-back edges for loop rounds, the End node at the natural end of a workflow, and the region subtypes `background` and `registered`.

## Document

```json
{
  "irVersion": "1.2",
  "generator": { "name": "workflow-steps", "version": "0.1.0" },
  "workflows": [ ... ],
  "diagnostics": [ { "severity": "warning", "message": "...", "file": "...", "line": 12 } ]
}
```

`diagnostics` are things the analyser wants a person to know that are not in the graph: an entry file it could not read, a workflow name that was asked for and not found, two workflows with the same name.

## Workflow

| Field | Meaning |
|---|---|
| `name` | The exported function's name. |
| `title` | The first sentence of the comment directly above the function, when there is one. |
| `loc` | Where the function is. |
| `body` | Ordered ids of the top-level nodes and regions. The main line, in source order. |
| `nodes` | Every node, flat, in reading order. |
| `regions` | Every region, flat. Nesting is by `parent`. |
| `edges` | Flow between nodes. |
| `handlers` | Signals, updates and queries the workflow registers. |

The graph is given twice on purpose. `edges` say what follows what. `body` and each region's `children` say what contains what, in order. A flowchart renderer uses the first, a structured or indented renderer the second, and neither has to rebuild the other.

## Node

| Field | Meaning |
|---|---|
| `id` | Stable id. See below. |
| `kind` | One of the kinds below. A closed set. |
| `subtype` | Finer than kind. Free text. Adapters put their own words here. |
| `label` | Line one. What a person calls the step. |
| `labelSource` | `summary`, `comment`, `adapter` or `derived`. `derived` means nobody wrote it. |
| `detail` | Line two. One fact: the condition, what it waits for, the workflow type. |
| `name` | The runtime identity when it is static: activity type, child workflow type, signal name, patch id. |
| `summary` | The call's static `summary` option. The overlay matches on it. |
| `durationMs` | A static timer duration or wait timeout. Absent when it is computed. |
| `timeout` | `true` on a wait that starts a timer, whether or not the duration is static. |
| `arms` | Named ways out: `{ id, label, region? }`. `region` is the arm's region when the arm holds nodes. |
| `waitsFor` | On a wait: the signals and updates whose handlers write what its predicate reads. |
| `unknown` | `{ code, message }`. Only on `unknown` nodes. |
| `region` | The innermost region. Absent at the top level. |
| `loc` | `{ file, line, endLine }`. `file` is relative to the analysis root (the working directory by default). A file outside the root is relative to the directory the entry files share. It is never absolute. Lines are 1-based. |
| `sites` | The call expressions the node stands for. See "Call sites". |

### Node kinds

| Kind | What it is | Subtypes |
|---|---|---|
| `start` | The workflow function's entry. One per workflow, id `<workflow>/start`. | |
| `activity` | An activity call, or a Nexus operation. With an adapter, any durable call the adapter maps here. | `local`, `nexus` (`executeOperation`, 1.1), `nexus-start` (`startOperation`, 1.1) |
| `child` | A child workflow. | `start`, `execute` |
| `timer` | `sleep`, or `setTimeout` in workflow code. `durationMs` is present only when the length is static. A computed length is labelled "Wait, time computed". | |
| `wait` | Something the workflow waits for. | `condition`, `trigger`, `child-result`, `handlers` (`condition(allHandlersFinished)`, 1.1), `nexus-result` (1.1), `cancellation` (`await CancellationScope.current().cancelRequested`, 1.1) |
| `signal` | A message sent to another workflow. | `signal`, `cancel` |
| `decision` | An `if`, `switch`, ternary or short-circuit (`a && await b()`, `x ?? await y()`) that changes which steps run. | `if`, `switch`, `try` (a `try` with no visible step whose `catch` holds steps, 1.1) |
| `marker` | A version gate, or a recursive call that is not expanded. | `patch`, `deprecate-patch`, `repeat` |
| `continue-as-new` | Ends this execution and starts the next. | |
| `end` | An arm that ends. | `return`, `fail`, `break`, `continue` |
| `unknown` | Looks like a step and cannot be resolved from the source. | |

A node other than a `decision` can have `arms`: a `wait` with a timeout has `received` and `timed out`, an activity inside a one-step `try` has `ok` and `on error`, a `marker` from `if (patched(..))` has `patched` and `original`.

### Unknown

`unknown.code` is one of:

| Code | Meaning |
|---|---|
| `computed-name` | The activity, member or message name is a run-time value (`acts[name]()`). |
| `unresolved-import` | The called function is imported from a project file that could not be read. |
| `depth-limit` | Helper calls nested deeper than the analyser follows (default 16), or past the 4000 helper calls followed in one workflow. |
| `query-step` | A step inside a query handler. Temporal does not allow it. |
| `unresolved-handler` | A `setHandler` whose definition is not a visible `defineSignal` / `defineUpdate` / `defineQuery`. The handler's `kind` is then a placeholder (`signal`): the real kind is not known. |
| `opaque-call` | (1.1) An awaited call the analyser cannot follow: a function received as a parameter, a function imported from a package, a class member it could not resolve, an awaited class instance, or closures kept in a list that nobody is seen to run. It may run steps. Nothing proves it does not. The message says which case, and points to `docs/adapters.md` for package calls. |

An unknown node keeps its place in the flow. The edges around it are real. Only its identity is missing.

A signal whose name is a run-time value (`handle.signal(nameVariable)`) is `unknown` with `computed-name`, not a `signal` node.

## Region

| Field | Meaning |
|---|---|
| `id` | Stable id. |
| `kind` | One of the kinds below. |
| `subtype` | Finer than kind. |
| `label`, `detail` | What the frame says. |
| `parent` | The enclosing region. Absent at the top level. |
| `children` | Ordered ids of the nodes and regions directly inside. |
| `of` | What the region belongs to. See the table. |
| `loc` | Where it is. |

| Kind | What it is | `of` | Subtypes |
|---|---|---|---|
| `arm` | One arm of a node with arms, or one branch of a `parallel` / `race`. | the node, or the fork region | |
| `loop` | A loop whose body holds a step. Not unrolled. | | `for-each`, `while`, `repeat` |
| `parallel` | `Promise.all` / `allSettled`. Also a loop that starts steps without `await` and joins them later. | | `each` (a parallel map), `pool` (N workers) |
| `race` | `Promise.race` / `any`. | | `each` |
| `try` | The steps a compensation guards. | | |
| `compensation` | A `catch` that holds steps. | its `try` region | `on-error`, `on-cancel` |
| `scope` | A `CancellationScope`. | | `non-cancellable`, `cancellable`, `with-timeout` |
| `handler` | The body of a signal or update handler that holds steps. | the handler id | `signal`, `update`, `query` |
| `group` | The steps of one helper function, where it was called. | | `finally` (a `finally` block: runs on success and on failure, 1.1), `callback` (a callback handed to code the analyser cannot see into, 1.1), `background` (steps started without `await`, 1.2), `registered` (closures run from a list, no order drawn, 1.2) |

Where regions are listed:

- A decision's arm regions are reached from the node's `arms[].region`. They are not in any `children` list.
- A fork's arm regions are `children` of the `parallel` or `race` region.
- A `compensation` region is listed in the same `children` list as its `try`, after the flow.
- A `handler` region is reached from `handlers[].region`. It has no parent and is not in `body`.

Every node is reachable from `start` by following edges, except nodes inside a `handler` or `compensation` region. A `compensation` whose catch does not rethrow has edges from its last steps to whatever follows the `try`. The test suite checks reachability on every fixture.

Walking `body`, then for each node its `arms[].region`, then each region's `children`, then `handlers[].region`, visits every node exactly once. The test suite checks this.

## Edge

| Field | Meaning |
|---|---|
| `id` | `<from>-><to>` plus `:<arm>` when it leaves by an arm, plus `~next` for the edge that starts the next round of a loop. |
| `from`, `to` | Node ids. Always nodes, never regions. |
| `arm`, `label` | The arm of `from` this edge leaves by, and its label. |
| `kind` | `flow`, or `loop-back`. A `loop-back` edge runs from a `continue-as-new` node to the start, or (1.2, id ends in `~next`) from where a loop round ends to the loop's first step. |

What edges do not say:

- A loop has one `loop-back` edge from each place a round ends (falling off the body, `continue`) to its first step. A `flow` edge leaves the loop from wherever the body can fall through or `break`. A loop whose body always returns or throws has no edge onward: what follows it is joined to the step before the loop.
- Steps started without `await` sit in a `group` region with subtype `background`. One edge leads into it. The main line goes on from the step before it, not from its end. A callback handed over in an object (`callback` group, "When x is called") built without `await` is drawn the same way.
- Closures run from a list (`group`, subtype `registered`, "Those registered so far") have no edges between them: which of them run, and in what order, depends on how far the workflow got.
- Every exit of a `try` (falling off, `return`, `break`, `continue`) passes through its `finally` group.
- A catch that returns from a helper, breaks or continues has edges to where that leads. A catch that rethrows after steps ends in a `Fail` end node.
- A `try` and its `compensation` are not joined by an edge. `compensation.of` names the `try`.
- A handler region has edges only inside itself. A handler runs beside the main line, whenever its message arrives.
- A `parallel` or `race` region has one edge from the node before into each arm, and one from each arm to the node after.

## Handler

`{ id, kind, name, region?, unknown?, loc }`. `kind` is `signal`, `query` or `update`. `name` is the message name, or `"*"` for a default handler. `region` is set when the handler's body holds steps. `unknown` is set when the name could not be read.

## Ids

Two forms.

**Named steps**: `<workflow>/<kind>:<name>#<n>`. The name is the runtime identity: the activity type, the child workflow type, the signal name, the patch id. `n` counts calls of that name in reading order, across the workflow.

```
moneyTransfer/activity:withdraw#1
moneyTransfer/activity:sendReceipt#2
quarterlyReport/child:archiveReport#1
```

**Structure** (decisions, waits, timers, ends, regions, and steps with no static name): a path. `<parent>/<kind>#<n>`, where the parent is the enclosing region or the workflow, and `n` counts that kind among its siblings. An arm region is `<node id>:<arm id>`.

```
moneyTransfer/decision#1
moneyTransfer/decision#1:yes/wait#1
moneyTransfer/decision#1:yes/wait#1:timeout/end#1
cart/loop#1/loop#1
```

Inside a handler region, named steps are counted within the handler: `subscription/handler:update:changePlan/steps/activity:updatePlan#1`.

### What does not change an id

- Adding, removing or moving anything that is not a step: logging, variables, comments, blank lines.
- Renaming a variable, a parameter, or the local alias of an activity.
- Changing a label, a comment or a summary.
- Adding a step with a new name. It gets one new id and nothing else moves.
- Any change to another workflow, or (for the main line) to a handler.

### What does

- Adding another call of the same activity earlier in the workflow shifts that activity's `#n` from there on.
- Adding a decision, wait, timer or loop before a sibling of the same kind shifts that kind's `#n` in that region, and with it the path of everything inside.
- Wrapping steps in a new branch, loop or `try` changes the path of the structure inside it. Named steps keep their id.
- Renaming an activity changes its id. It is a different step.

Ids are not line numbers and not hashes of the source. They are made of the things a reader would use to point at a step: its name, and where it sits.

## Call sites

`sites` lists the call expressions a node stands for:

```json
{ "file": "money-transfer.ts", "pos": 1450, "end": 1502, "via": [ { "file": "...", "pos": 0, "end": 0, "fnPos": 0 } ] }
```

`pos` and `end` are character offsets of the call expression. `via` is the chain of helper calls the analyser followed to reach it, outermost first, with `fnPos` the helper function's start. A node has more than one site when two calls were folded into it. Offsets change with every edit. They are for tools that rewrite source at build time, and `diff` ignores them. Pass `sites: false` (or `--no-sites`) to leave them out.

## Versioning

`irVersion` is `major.minor`. A minor version adds optional fields, node subtypes, region subtypes or `unknown` codes. A major version changes or removes a field, a kind, or the id scheme. A reader should accept any `1.x` and ignore fields it does not know.

## What is drawn and what is not

- A decision is drawn only where it changes which steps run. After helpers are inlined, a decision, loop or helper frame that holds no step, and whose early returns skip no step, is removed. A decision whose arms all lead to the same node is removed.
- `throw`: a guard (`if (!x) throw` with nothing before the throw in its block) is not drawn. A throw after steps in its block, a `switch` case that only throws, and an `else` arm that only throws when the other arm has steps are drawn as an end node with subtype `fail`. A throw inside a `try` that has a `catch` is not a fail.
- The normal path ends in an end node (`<workflow>/end#n`, subtype `return`). A loop that never exits has none after it.
- A node that cannot be reached from the start is not emitted, except inside handler and compensation regions.
- Helper calls are followed 16 deep (`maxDepth`) and at most 4000 helper calls per workflow. Past either limit the call is an `unknown` with code `depth-limit`.
- A workflow whose Mermaid text is over 45,000 characters gets a warning diagnostic. Mermaid stops at 50,000 by default.

## Comment labels

A comment names a step when all of this holds:

- It is the comment directly above the statement, or at the end of the first line of the statement. A block comment must be on one line.
- The statement produces exactly one step, decision or frame. A comment on a call does not name a decision inside the helper it calls. A comment names a decision only on the `if` or `switch` itself.
- `// @step Some name` is always taken as written.
- Otherwise a leading list marker (`2)`, `1.`, `-`, `*`, `step 3:`) and a closing aside in brackets are dropped first. Then the text must be at most 60 characters. It must start with a capital letter, or be at most 6 words. It must not contain code characters (brackets, `=`, `;`, a dotted name, a URL), must not be two sentences, must not end in `,` or `:`, must not be a tool directive or a TODO, and must not open like a remark about the code ("this", "we", "if", "when", "note", "make sure" and similar).

On a loop, a parallel region or a race, the comment is added after the structural word: "For each: Handle the lot", "Repeat: ...", "In parallel: ...", "First to finish: ...". A helper whose body is one loop or one parallel region gives the frame its name: "Load all: for each x".

A `sleep` or `setTimeout` whose length is capped with `Math.min` is labelled "Wait, time computed". The cap is in `detail` ("at most 12 hours") and `durationMs` is not set.

A comment that fails the rule is ignored without a message. The label is then derived from the call. `labelSource` says which one was used.
