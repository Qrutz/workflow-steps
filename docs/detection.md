# Which functions are workflows

A Temporal Worker registers every function that its workflows module exports. The analyser reads source only. It does not know which file the Worker loads, so it uses the rule below.

## The rule

1. A candidate is a function exported by a file you pass in. Async or not. Declared with `function` or as a `const` arrow. A default export counts, under the name `default` when it has no name of its own.
2. Re-exports are followed: `export * from "./x"`, `export { a as b } from "./x"`, `export { a }` of an import, `export const b = impl.a`, `export const { a: b } = impl`.
3. A function declared in a file that imports `@temporalio/client`, `@temporalio/worker`, `@temporalio/activity`, `@temporalio/testing` or `@temporalio/nexus`, and no workflow module, is never a candidate. That file is client, worker or activity code.
4. A candidate is listed when it holds a step: an activity, a child workflow, a timer, a wait, a signal sent, continue-as-new, a version gate, a Nexus operation, or a message handler. A decision or a return alone is not a step.
5. A call that cannot be followed (an `unknown` node) counts as a step only when the function's file imports a workflow module. A workflow module is `@temporalio/workflow`, a module named in `temporalModules`, or another `@temporalio/*` package that runs inside workflows. In a file that also imports the worker, activity or testing package, only resolved steps count.
6. An exported function that another workflow calls directly is a helper, and is not listed, in two cases: it calls a function it was handed as a parameter, or no other function in its file is a workflow of its own. Otherwise it is listed as well as being drawn inside its caller. A function passed to `startChild` or `executeChild` is always listed.

## Names

A workflow is listed under the name it is exported by. When you pass a directory, each function is listed once, under the name its own file exports. If a barrel exports it under another name, an `info` diagnostic says so. Pass the barrel file alone to list workflows under the names the Worker registers.

Two listed workflows with one name: the second is `name~2`, with a warning. A file under `test/`, `tests/`, `__tests__/` or `__mocks__/`, or named `*.test.*` / `*.spec.*`, never takes the bare name from a source file. `--workflow` accepts the bare name and the `name~2` form.

## What a directory scan reads

`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.mjs`, `.cjs`, `.jsx`. A `.js` file is skipped when a TypeScript file of the same name sits beside it, or when it is larger than 400 kB. Test files, declaration files, `node_modules`, build output and hidden directories are skipped. Files that do not reach a workflow module through their imports are skipped, except files named `workflow.*` or `workflows.*`.

`#name` specifiers are resolved through the `imports` map of the nearest `package.json`. Other non-relative imports need `--project`.

## What it says when it lists nothing

- An exported async function in a workflow module with no step: an `info` diagnostic names it and points to `docs/adapters.md`. This is what you see when all the work goes through an SDK plugin or a wrapper the analyser has no rule for.
- A re-export of a project file that cannot be read: a warning.

## What it does not do

- It does not read CommonJS `module.exports`.
- It does not list a workflow in a file with no Temporal import whose only call goes into a package. Name it with `--workflow` and it is drawn with an `unknown` node.
- A client function that passes an exported function to `.start`, `.execute` or `.signalWithStart` is not treated as calling it. This holds only when the receiver comes from `@temporalio/client` or `@temporalio/testing`, or the file imports one of them. On any other receiver (`pool.execute(job)`), the function's steps are drawn in a callback frame.
- A subpath `/client`, `/worker`, `/activity`, `/activities` or `/testing` of any `@temporalio/*` package is host code, like `@temporalio/client`. A file that imports only such modules is not workflow code, and `setTimeout` in it is not a timer.
