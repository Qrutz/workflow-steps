# workflow-steps for coding agents

For an agent working in a project that has Temporal TypeScript workflows. `workflow-steps` reads the workflow source and returns each workflow as a step diagram. It runs nothing, needs no Temporal server, and writes no file unless you pass `--out`.

Use it when the user asks what a Temporal workflow does, asks for a diagram or flowchart of a workflow, or asks you to review a change to workflow code. Read the diagram first, then open the source only where you need detail.

## What does this workflow do

```sh
npx workflow-steps src/workflows                                # every workflow, as Mermaid
npx workflow-steps src/workflows --workflow moneyTransfer       # one workflow
npx workflow-steps src/workflows --workflow moneyTransfer --json --no-sites   # the step graph
```

Pass a directory, a file, or `.` for the whole repository. stderr has one line that says what was found, with step and unknown counts:

<!-- generated: workflow-steps src/workflows | in=main stream=stderr -->
```text
1 workflow in 2 files: moneyTransfer (10 steps)
```
<!-- /generated -->

A `--workflow` name that matches nothing is exit 2, and the message lists the workflows that were found. With several workflows, the Mermaid on stdout is several flowcharts in a row, not one document: use `--workflow <name>` to get one.

Reading the Mermaid:

| Mermaid | Meaning |
|---|---|
| `n2["Charge"]` | an activity |
| `n4[["Start shipment"]]` | a child workflow |
| `n5{{"Wait for review"}}` | a timer or a wait (signal, update, condition, child result) |
| `n3{"Amount over 10000?"}` | a decision. The edge labels are its arms |
| `n7>"Signal poke"]` | a signal sent to another workflow |
| `n1(["Start"])`, `(["End"])`, `(["Fail"])`, `(["Continue as new"])` | entry and exits |
| `subgraph r1["..."]` | a frame: a loop, parallel branches, a race, a `try`, a compensation, a cancellation scope, or the steps of one helper function |
| `r1 -.->\|"on failure"\| r3` | the compensation that runs when a step in the frame fails |
| `subgraph msgs["Messages"]` | the signals, updates and queries the workflow handles |
| `n9["? ..."]:::unknown` | a step the analyser could not resolve |

Reading the JSON (`irVersion`, `workflows[]`, full reference in [docs/ir.md](docs/ir.md)):

- `nodes[]`: `id`, `kind`, `label`, `detail`, `name` (the activity type, child workflow type or signal name), `loc` (`file`, `line`). Kinds: `start`, `activity`, `child`, `timer`, `wait`, `signal`, `decision`, `marker`, `continue-as-new`, `end`, `unknown`.
- `regions[]`: `kind` is `arm`, `loop`, `parallel`, `race`, `try`, `compensation`, `scope`, `handler` or `group`. Nesting is by `parent`. A loop is one region and is never unrolled.
- `edges[]`: `from`, `to`, and `arm` for the way out of a decision or a wait.
- `handlers[]`: signals, updates and queries, each with `kind` and `name`. Top-level `diagnostics[]`: warnings, such as two workflows with one name.

## Unknown steps

A node of kind `unknown` has `unknown.code` and `unknown.message`, and a handler can have `unknown` too. Its place in the flow is real. Only what it does is missing. Tell the user about each one: say which call it is (`loc`), give the reason from the message, and do not describe that step as if you knew it. Open the source at `loc` if you need to say more.

Codes: `computed-name` (the name is a run-time value), `opaque-call` (an awaited call into a package or a function the analyser cannot see into), `unresolved-import`, `unresolved-handler`, `depth-limit`, `query-step`. For `opaque-call` and wrapper SDKs, an adapter config fixes it: [docs/adapters.md](docs/adapters.md).

## Review a change to a workflow

```sh
npx workflow-steps diff --base main                       # main against the working tree, in words
npx workflow-steps diff --base main --head HEAD --json    # two commits, as data
npx workflow-steps diff --base main --format markdown     # a pull request comment with pictures
```

Each line is one change: `+` added, `-` removed, `>` moved, `~` changed. The `Replay:` line counts the changes that alter the commands the workflow sends. Those can break executions that are still open, unless they are behind `patched()`. Report that line to the user. When nothing changed, stdout is `No step changes.`

## Keep committed diagrams fresh

```sh
npx workflow-steps src/workflows --out docs/workflows            # write or update, then commit
npx workflow-steps src/workflows --out docs/workflows --check    # exit 1 when stale, writes nothing
```

After you edit workflow code in a project that commits its diagrams, run the first command and include the changed files in your commit. For a JSON report from the check, add `--json`: it checks the same files and prints the report on stdout.

## Output contract

- stdout is the result and nothing else. Messages for a person are on stderr.
- `--json` on any command: stdout is one JSON document. On failure: `{ "ok": false, "error": "..." }`.
- Exit 0: done. Exit 1: a check failed (stale diagram, `--strict` found unknown steps, `diff --exit-code` found a change). Exit 2: bad usage or unreadable input.
- No workflow found is exit 0 with empty stdout and an explanation on stderr. Check for it. Full contract: [docs/cli.md](docs/cli.md).

## MCP

`npx -y workflow-steps mcp` is an MCP server on stdio with the read-only tools `analyse`, `check` and `diff`. They return what the commands above print. Setup per client: [docs/mcp.md](docs/mcp.md).

## Limits to tell the user about

- The diagram is the shape of the code. It says nothing about any real run: not which branch ran, not timings, not failures.
- It does not see arguments, retry policies, or what happens inside an activity.
- Steps run by a third-party layer (an AI SDK plugin, an agent framework) show as `unknown` until an adapter config describes them.
- Background work that is never awaited is drawn as if it ran in sequence.
- Labels can come from code comments. A label is a hint. The `name` field and `loc` are facts.
- The diff compares steps. A change in arguments or inside an activity is not reported.

## Snippet for your project's AGENTS.md or CLAUDE.md

```md
## Temporal workflows

- To see what a workflow does, run `npx workflow-steps src/workflows --workflow <name>` and read the Mermaid before reading the code. Steps marked `?` are unknown to the tool: say so.
- To review a change to workflow code, run `npx workflow-steps diff --base main` and report the step changes and the `Replay:` line.
- Diagrams are committed in `docs/workflows`. After changing a workflow, run `npx workflow-steps src/workflows --out docs/workflows` and commit the result.
```
