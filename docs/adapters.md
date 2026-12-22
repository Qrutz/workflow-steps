# Adapters

An adapter tells the analyser how to read calls that are not Temporal's own API. It is a config object: JSON for the plain cases, a `.ts` or `.js` module when a rule has to compute something.

```
workflow-steps src/workflows --config steps.config.json
```

```ts
import type { StepsConfig } from "workflow-steps";
const config: StepsConfig = { temporalModules: [...], rules: [...], passthrough: [...], maxDepth: 16 };
export default config;
```

| Field | Meaning |
|---|---|
| `temporalModules` | Modules that re-export Temporal's workflow API. `sleep` imported from one of these is Temporal's `sleep`. `@temporalio/workflow` is always included. |
| `rules` | Checked in order, before the built-in Temporal rules. The first match wins. |
| `passthrough` | One-argument value wrappers whose name says nothing. With `"text"` listed, `text(order.id)` reads as "id". |
| `maxDepth` | How deep helper calls are followed. Default 16. |

## Matching

```json
{ "match": { "import": "@acme/workflow", "name": "actions.*" } }
{ "match": { "callee": "humanApproval" } }
```

- `name` is the callee as a dotted path of **imported** names. `import { actions as a }` then `a.ship()` is still `actions.ship`. `import * as sdk` then `sdk.actions.ship()` is too.
- Calls along the way are skipped: `objects.order.where(x).take(5)` is `objects.order.where.take`. The arguments of each call are available to `build` as `call.chain`.
- A constant is followed: `const q = objects.order.where(x); q.take(5)` is the same path.
- `*` is one segment, `**` any number, `a|b` alternatives within a segment.
- `import` restricts the rule to that module. An identifier with no declaration in the file matches any `import`, so snippets work.
- `callee` matches the callee as written in the source, with the same pattern syntax and no import check. Use it for local functions and globals.
- In a `.ts` config, `match` may be a function `(call) => boolean`.
- A computed member (`actions[name]()`) matches no pattern. If a rule's pattern covers that namespace (`actions.*`), the call is drawn as `unknown`.

## What a rule produces

| Field | Meaning |
|---|---|
| `kind` | The node kind. Default `activity`. |
| `subtype` | Your own word for it. |
| `label` | Where line one comes from. See below. |
| `detail` | Where line two comes from. Default: the dotted path. |
| `name` | The step's identity, used in its id. Default: the last path segment. |
| `arms` | `{ truthy, falsy, via? }`. When an `if` right after the call tests its result, the test folds into the node as two arms. `via: "ok"` requires the test to read `result.ok`. |
| `terminal` | The call ends the workflow. |
| `ignore` | Not a step, and nothing inside its arguments is looked at. For logging and metrics. |
| `wrapper` | `{ labelArg }`. The call wraps a step: its string argument at that index labels the step in its other arguments. `expectOk(await step(), "Label")`. |
| `each` | `{ body, over?, parallel? }`. The call loops over a callback: a `loop` (or `parallel`) region around the callback's steps. `body` and `over` are argument indexes. |
| `build` | `.ts` / `.js` only. `(call) => override`. Returns any of the fields above as computed values, or `null` for "not a step after all". |

A label spec is one of:

- `"Fixed text"`. `$member` is replaced with the humanised last segment.
- `{ "arg": 1 }`. A string or template argument. A template keeps its placeholders: `` `Order ${id} late` `` reads "Order {id} late".
- `{ "arg": 1, "prop": "title" }`. One property of an object argument.
- `{ "member": "words" }` or `{ "member": "verb-noun" }`. `chargeCustomer` reads "Charge customer". `orderModify` reads "Update order" with `verb-noun`.
- An array of the above: the first that resolves.

A label read from an argument was written by a person, so it wins over a comment and counts as labelled in `--check`. A label derived from the member name does not.

## `build`

```ts
{
  match: { import: "@acme/workflow", name: "notify" },
  kind: "activity", subtype: "notify",
  build: (call) => {
    const topic = call.h.prop(call.args[0], "topic");
    return { label: topic ? `Notify ${call.h.valueOf(topic)}` : "Notify", detail: call.h.template(call.h.prop(call.args[0], "title")) ?? "" };
  },
}
```

`call` has `module`, `name`, `path`, `member`, `chain`, `args`, `node` (the TypeScript `CallExpression`) and `text`. `call.h` has readers so a rule seldom touches the AST: `template`, `nameOf`, `valueOf`, `prop`, `duration`, `constOf`, `chainOf`, `unwrap`, and the text helpers `words`, `cap`, `clip`, `plural`, `kebab`, `verbNoun`.

`build` may return `explicitLabel: true` (the label was written by a person), `noCommentLabel: true` (a comment above must not replace it), `noun` (the singular thing the step returns a list of, which names a loop over its result), and for `each` rules `eachLabel` / `eachDetail`.

## A complete example

[`examples/rhetra.config.ts`](../examples/rhetra.config.ts) maps a wrapper SDK with eight kinds of call: writes, reads through a lazy query builder, callable functions, child modules, an approval, a durable sweep, a model call from another package, and a labelling wrapper. It is an example adapter for a wrapper SDK built on Temporal, written by the author of this tool for their own SDK. The test suite runs it against short workflow snippets written for that SDK.
