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

<!-- diff lane: fill in -->

## mcp

```
workflow-steps mcp
```

A Model Context Protocol server on stdio with three tools: `analyse`, `check` and `diff`. It takes no options.
Stdout carries protocol messages only. The server exits 0 when stdin closes.
Each tool runs the command above in-process and returns what it prints. A run that would exit 2 comes back as a tool result with `isError: true`.
The tools never write files, and accept only `.json` adapter configs. Setup for each client and the tool arguments: [mcp.md](mcp.md).
