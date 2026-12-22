# The command line

This page is the contract. Scripts, CI and agents can rely on what is written here.

```
workflow-steps <files or dirs...> [options]        analyse: draw or dump the step graph
workflow-steps <files or dirs...> --out <dir> --check    fail when the committed diagrams are stale
workflow-steps diff ...                            what changed between two versions
workflow-steps mcp                                 MCP server on stdio
```

Nothing is executed. The tool parses source files. It never imports or runs the code it reads.

## Rules that hold for every command

- **stdout is the result and nothing else.** Diagnostics, progress and findings for a person go to stderr.
- **`--json`** on any command makes stdout one JSON document. On failure with `--json`, stdout is `{ "ok": false, "error": "<one sentence>" }`.
- **Exit codes**

  | Code | Meaning |
  |---|---|
  | 0 | Done. Checks passed. |
  | 1 | A check failed: diagrams are stale, `--strict` found unknown steps, or `diff --exit-code` found a difference. |
  | 2 | Bad usage or unreadable input: unknown flag, missing file, invalid JSON, not a git repository. |

- An unknown flag is an error (exit 2). It is never ignored.
- Relative paths are resolved against the working directory.
- Output is deterministic. The same input gives the same bytes.

## analyse

```
workflow-steps <files or dirs...> [options]
```

| Option | Meaning |
|---|---|
| `--format mermaid\|json\|markdown\|html` | Output. Default `mermaid`. `markdown` is a fenced Mermaid block per workflow. `html` is one page that renders in a browser. |
| `--json` | Same as `--format json`: the step graph (the IR, see [ir.md](ir.md)). |
| `--out <dir>` | Write one file per workflow instead of printing. |
| `--workflow <name>` | Only this workflow function. Repeatable. |
| `--project <tsconfig.json>` | Follow tsconfig `paths` aliases when resolving helpers. |
| `--config <file>` | Adapter rules for a wrapper SDK. See [adapters.md](adapters.md). |
| `--direction TD\|LR` | Mermaid flow direction. Default `TD`. |
| `--details` | Mermaid: add each node's detail line. |
| `--no-sites` | Leave call-site offsets out of the JSON. |
| `--strict` | Exit 1 when any workflow has `unknown` steps. |
| `--max-unknown <n>` | With `--strict`: unknown steps allowed per workflow. Default 0. |
| `--max-unlabeled <n>` | With `--strict`: activities and children with a derived label allowed. Default: no limit. |
| `--check` | With `--out`: write nothing, compare, exit 1 when a file is missing or different. |

When no workflow is found, stdout is empty (or an IR with `"workflows": []`), stderr says so, and the exit code is 0. With `--check` or `--strict` it is 1.

<!-- analyse lane: JSON shapes for `--out --json`, `--check --json`, `--strict --json` go here -->

## check: is the committed diagram stale

<!-- analyse lane: fill in -->

## diff

What changed in each workflow between two versions: in words, as a picture, or as JSON.

```
workflow-steps diff --base <ref> [--head <ref>] [files or dirs...]   two commits
workflow-steps diff --before <path> --after <path>                  two files or directories of source
workflow-steps diff <before.json> <after.json>                      two step graphs written with --json
```

| Option | Meaning |
|---|---|
| `--base <ref>` | The commit, branch or tag to compare from. |
| `--head <ref>` | The commit to compare to. Default: the working tree, uncommitted edits included. |
| `--merge-base` | Compare from the common ancestor of base and head. This is what a pull request shows when the base branch has moved on. |
| `--before <path>`, `--after <path>` | Two files or two directories of source, outside git. |
| `--format text\|markdown\|mermaid\|json` | Default `text`. `markdown` is a pull request comment. `mermaid` is the pictures only. |
| `--json` | Same as `--format json`. |
| `--exit-code` | Exit 1 when a workflow changed. Without it a difference is exit 0. |
| `--workflow <name>` | Only this workflow function. Repeatable. |
| `--project <tsconfig.json>` | Follow tsconfig `paths` aliases. With `--base` it is read from each commit. |
| `--config <file>` | Adapter rules. Always read from the working tree and used for both sides. |
| `--direction TD\|LR`, `--details` | For the pictures, as in analyse. |
| `--no-diagram` | `markdown`: words only. |
| `--no-replay-note` | Leave out the notes about replay. |
| `--max-length <n>` | `markdown`: the longest output, in characters. Default 65000. |

### Two commits

`--base` reads the commit's files from git objects (`git ls-tree`, `git cat-file`). Nothing is checked out, no worktree or temporary clone is made, and the working tree and the index are not touched. Helpers in other files are read from the same commit as the workflow that calls them.

- Paths are relative to the working directory. With no path, the whole repository is compared. File names in the output are relative to the top of the repository.
- A path that exists on one side only is fine: its workflows are new, or removed. A path on neither side is exit 2.
- A workflow whose file moved is the same workflow. Ids do not hold the file path.
- `--project` is read from each commit, because aliases belong to the source they resolve. When the file is missing in a commit, that side is analysed without aliases.
- `--config` is read from the working tree, once, for both sides. The diff then shows what changed in the workflows and not what changed in the adapter rules. A `.js` or `.ts` config is imported, which runs it.
- Not a git repository, an unknown ref, or git not installed: exit 2 with one sentence. In a shallow clone the sentence says which `git fetch` gets the missing commit.

### How steps are paired

Ids count calls (`activity:ship#2`), so one new call of `ship` renumbers every later one. The diff does not pair by id. It reads each workflow as a tree (the main line, arms, loops and other regions, handlers) and aligns the two trees list by list: a named step pairs with a step of the same name, a branch or a loop with one that reads the same or mostly holds the same steps. One inserted call is reported as one insertion.

What is left unpaired on both sides is paired only when there is exactly one candidate, and reported as moved. It says less when it cannot be sure:

- Two candidates for a move: both are reported as removed and added.
- A step that could have moved, or could have been replaced where it stood: removed and added.
- A workflow whose name changed and whose steps did not: renamed. If the steps changed too: removed and added.
- Steps that only entered or left a helper function are not a change. Steps that had a `try` put around them are reported as moved into it, and not as a replay risk, because they run in the same order.

The diff compares step graphs. It does not see arguments, retry options, or a change inside an activity.

### Words

One sentence per change, grouped by workflow. Order: steps added, removed, moved or replaced, in reading order; then handlers; then steps that changed (a timer's duration, a wait's timeout, a condition); then labels.

```
moneyTransfer  (src/workflows/money-transfer.ts)
  + Added branch "Amount over 50000?" after "Amount over 10000 or risk is high?", with 1 new step: "File compliance report".
  - Removed activity "Receipt to the recipient" (was after "Receipt to the sender", inside the helper "Settle").
  > Moved activity "Ship": now after "Notify" (was after "Charge").
  ~ Changed wait "Wait for review": the timeout is now 4 hours (was 2 hours).
  Replay: 3 step changes alter the commands this workflow sends. None is behind patched().

1 workflow changed.
```

`+` added, `-` removed, `>` moved, `~` changed or replaced. When nothing changed, stdout is `No step changes.` and the exit code is 0.

### The replay note

A step that is added, removed, moved or replaced changes the commands a workflow sends. An execution that started on the old code and is still open can then fail replay with a non-determinism error, unless the change is behind `patched()`.

The note counts those changes per workflow and says how many are behind a gate. A change counts as behind a gate when it is inside the `patched` arm of a version gate, or when old steps moved unchanged into the `original` arm of a gate added in the same change. A changed timer duration or condition is not counted.

The note is a count of what the graph shows. It does not know whether any execution is open, and it does not check that the `original` arm matches the old code line for line. `--no-replay-note` turns it off.

### `--format markdown`

A pull request comment:

- Line one is `<!-- workflow-steps-diff -->`. It does not render. A bot finds its own comment by it. It is there when nothing changed too.
- A summary line: how many workflows changed, were added, removed or renamed, and which commits were compared.
- Per workflow: the sentences as a list, the replay note, and the picture in a fenced `mermaid` block. A picture of more than 40 lines is folded in `<details>`. A new workflow gets its plain diagram, folded.
- Labels come from source comments, so they are printed as code spans. A label cannot add markup or mention anyone.
- The output stays under `--max-length` (default 65000; GitHub refuses a comment over 65536). When it is too long, pictures are dropped first, from the last workflow back, with a line that says so. If it is still too long, workflows are cut from the end and the comment says how many.

### `--format mermaid`

One flowchart per changed workflow, each after a `%% workflow: <name>` line. It is the workflow after the change, with what was removed drawn where it stood.

| Class | Sign in the label | Drawn |
|---|---|---|
| `added` | `+` | green, heavy border |
| `removed` | `-` | red, dashed border, dashed red edges to its old neighbours |
| `changed` | `~` | yellow, heavy border |
| `moved` | `>` | blue, heavy border, at its new place |

Each class sets fill, border and text colour, so it reads on GitHub's light and dark themes. The sign is in the label so that colour is not the only cue. A legend lists the classes in use. Unchanged workflows are not drawn, and with no change stdout is empty.

### `--json`

One document. Field names are stable within a major version; new optional fields can appear. The example shows one of the five changes.

```json
{
  "ok": true,
  "before": { "ref": "main", "commit": "6160b0864f0e0cf2d387049b198197c90aaac04e" },
  "after": { "worktree": true },
  "same": false,
  "summary": { "changed": 1, "added": 0, "removed": 0, "renamed": 0, "unchanged": 4 },
  "workflows": [
    {
      "name": "moneyTransfer",
      "status": "changed",
      "file": { "before": "src/workflows/money-transfer.ts", "after": "src/workflows/money-transfer.ts" },
      "steps": 11,
      "changes": [
        {
          "type": "added",
          "item": { "id": "moneyTransfer/activity:notifySupport#2", "what": "node", "kind": "activity", "label": "Notify support", "name": "notifySupport" },
          "where": {
            "inside": [ { "id": "moneyTransfer/try#1", "kind": "try", "label": "Compensated on failure", "text": "the block \"Compensated on failure\"" } ],
            "after": { "id": "moneyTransfer/activity:deposit#1", "what": "node", "kind": "activity", "label": "Deposit", "name": "deposit" }
          },
          "replay": "ungated",
          "text": "Added activity \"Notify support\" after \"Deposit\", inside the block \"Compensated on failure\".",
          "markdown": "Added activity `Notify support` after `Deposit`, inside the block `Compensated on failure`."
        }
      ],
      "replay": { "affected": 5, "gated": 0, "patches": [] }
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `before`, `after` | What was compared: `{ ref, commit }` for a commit (`mergeBase: true` with `--merge-base`), `{ worktree: true }`, or `{ path }`. |
| `same` | `true` when no workflow differs. |
| `summary` | Counts. Unchanged workflows are counted here and not listed. |
| `workflows[].status` | `changed`, `added`, `removed` or `renamed` (then `renamedFrom` is set). |
| `workflows[].steps` | Steps after the change, or before it for `removed`. Branches and exits are not counted. |
| `workflows[].replay` | `affected`: changes that alter the command sequence. `gated`: how many of those are behind a version gate. `patches`: the gates, `{ id, new }`. |
| `changes[].type` | `added`, `removed`, `moved`, `replaced`, `changed`, `handler-added`, `handler-removed`. |
| `changes[].item` | The step or region: `{ id, what, kind, subtype?, label, name? }`. The after side, except for `removed` and `handler-removed`. `id` is the id in that side's step graph. |
| `changes[].was` | `moved`, `changed`: the same item before. `replaced`: what stood there. |
| `changes[].also` | `moved`: neighbours that moved with it, from the same place to the same place. |
| `changes[].where` | `{ inside, after? }`: the enclosing containers, outermost first, and the sibling just before. For `removed`, where it was. |
| `changes[].from` | `moved`: where it was. |
| `changes[].contains` | `added`, `removed`: the steps that came or went with a branch, region or handler. |
| `changes[].fields` | `changed`: `{ field, before, after }` per field of the step graph that differs. |
| `changes[].cosmetic` | `true` when only a label or summary differs. |
| `changes[].replay` | `ungated` or `gated`, when the change alters the command sequence. `patch` names the gate. |
| `changes[].text`, `changes[].markdown` | The sentence, plain and as Markdown. |

On failure: `{ "ok": false, "error": "<one sentence>" }`, exit 2.

### Exit codes

| Code | When |
|---|---|
| 0 | Done. Also when workflows differ, unless `--exit-code` is given. |
| 1 | `--exit-code` and at least one workflow differs. |
| 2 | Bad usage, an unreadable file, not a git repository, an unknown ref, a path on neither side. |

In CI: [ci.md](ci.md).

## mcp

<!-- mcp lane: fill in, or link to mcp.md -->
