# The command line

This page is the contract. Scripts, CI and agents can rely on what is written here.

```
workflow-steps <files or dirs...> [options]              analyse: draw or dump the step graph
workflow-steps <files or dirs...> --out <dir> --check    fail when the committed diagrams are stale
workflow-steps diff ...                                  what changed between two versions
workflow-steps mcp                                       MCP server on stdio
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

- An unknown flag is an error (exit 2). It is never ignored. When a known flag is close, the message names it: `workflow-steps: unknown option --fromat (did you mean --format?)`.
- An error is one sentence on stderr, prefixed `workflow-steps: `.
- `--help` prints the usage. After a command (`workflow-steps diff --help`) it prints that command's usage.
- Relative paths are resolved against the working directory.
- Output is deterministic. The same input gives the same bytes.

## analyse

```
workflow-steps <files or dirs...> [options]
```

| Option | Meaning |
|---|---|
| `--format mermaid\|json\|markdown\|html` | Output. Default `mermaid`. `markdown` is a fenced Mermaid block per workflow. `html` is one page that renders in a browser. |
| `--json` | Same as `--format json`: the step graph (the IR, see [ir.md](ir.md)). With `--out` or `--strict`, stdout is a JSON report instead (see below). |
| `--out <dir>` | Write one file per workflow instead of printing. With `--format html`, one `index.html`. |
| `--check` | With `--out`: write nothing, compare, exit 1 when a file is missing, different or left over. |
| `--strict` | Exit 1 when any workflow has `unknown` steps. |
| `--max-unknown <n>` | Unknown steps allowed per workflow. Implies `--strict`. Default 0. |
| `--max-unlabeled <n>` | Activities and children with a derived label allowed per workflow. Implies `--strict`. Default: no limit. |
| `--workflow <name>` | Only this workflow function. Repeatable. |
| `--project <tsconfig.json>` | Follow tsconfig `paths` aliases when resolving helpers. |
| `--config <file>` | Adapter rules for a wrapper SDK. See [adapters.md](adapters.md). |
| `--direction TD\|LR` | Mermaid flow direction. Default `TD`. |
| `--details` | Mermaid: add each node's detail line. |
| `--no-sites` | Leave call-site offsets out of the JSON. |

`--strict` and `--check` can be combined. Each can fail the run.

### Which files are read

A file given by name is always analysed. A directory is walked, and these are skipped:

- directories named `node_modules`, `dist`, `build`, `out`, `coverage`, `test`, `tests`, `__tests__`, `__mocks__`, and every directory whose name starts with `.`,
- symlinked directories,
- files that are not `.ts`, `.tsx`, `.mts` or `.cts`, declaration files, and `*.test.ts` / `*.spec.ts`.

Of the files left, only those that import `@temporalio/workflow` (or a module your config names), directly or through relative imports, are analysed. Steps only come from those modules, so nothing is lost. This is a text scan, so pointing the tool at a repository root is fine: `npx workflow-steps .` reads every file once and parses only the Temporal ones. When a config has a rule that can match a call from any module (a `callee` rule, or a `name` rule without `import`), every file is analysed.

When no workflow is found, stdout is empty (or an IR with `"workflows": []`), stderr says what counts as a workflow and where to point the tool, and the exit code is 0. With `--check` or `--strict` it is 1.

### Output

- **mermaid** on stdout: one `flowchart` per workflow, each after a `%% workflow: <name>` comment line. With several workflows this is several diagrams in a row, not one valid Mermaid document. For several workflows, use `--out` (one `.mmd` file each) or `--format markdown`.
- **markdown**: a `## <name>` section with a fenced `mermaid` block per workflow. GitHub and most doc sites render it.
- **json**: the IR. See [ir.md](ir.md).
- **html**: one page with every workflow's diagram, its file and line, a "Download SVG" button and the Mermaid source to copy. This is the way to get SVG without installing anything else. The page loads Mermaid 12.4.1 from `cdn.jsdelivr.net`, pinned and checked with a subresource integrity hash, so **opening the page needs network access**. Without it, the page says so and still shows the Mermaid source. Names, titles and labels come from the analysed code and are escaped. The page's Content-Security-Policy allows no script except Mermaid and the page's own.

### --out

`--out <dir>` writes one file per workflow: `<name>.mmd`, `<name>.json` or `<name>.md`. Characters in the name other than letters, digits, `_`, `.` and `-` become `-`. With `--format html` it writes one `index.html`. The directory is created when it does not exist. A JSON file is a complete IR with one workflow.

Each file carries a marker that says the tool wrote it:

| Format | Marker |
|---|---|
| mermaid | first line `%% Generated by workflow-steps. Edit the workflow code, not this file.` |
| markdown | first line `<!-- Generated by workflow-steps. Edit the workflow code, not this file. -->` |
| json | `"generator": { "name": "workflow-steps", ... }` |
| html | `<meta name="generator" content="workflow-steps">` |

A file with the format's extension and the marker belongs to the tool. Every other file in the directory is left alone.

A run writes only the files whose content changed, and removes files that belong to the tool but that no workflow produces any more (a workflow that was renamed or deleted). With `--workflow`, nothing is removed, because the other workflows were not analysed. stderr lists what was written and removed.

### JSON reports

`--json` alone prints the IR. With `--out` or `--strict`, stdout is a report instead. The report has the same shape for every combination; a field is present only when its option was given.

This one is from `workflow-steps src/workflows --workflow cart --out docs/workflows --format mermaid --check --strict --json`, after someone edited `cart.mmd`:

```json
{
  "ok": false,
  "workflows": ["cart"],
  "files": [
    { "path": "docs/workflows/cart.mmd", "status": "changed" }
  ],
  "fix": "npx workflow-steps src/workflows --workflow cart --out docs/workflows --format mermaid --strict --json",
  "strict": {
    "ok": true,
    "workflows": [
      {
        "name": "cart", "ok": true, "steps": 5, "unknown": [],
        "unlabeled": [
          {
            "id": "cart/activity:applyChange#1",
            "label": "Apply change",
            "reason": "the label was derived from the identifier; add a summary or a comment",
            "loc": { "file": "src/workflows/entity.ts", "line": 33, "endLine": 33 }
          }
        ]
      }
    ]
  }
}
```

| Field | When | Meaning |
|---|---|---|
| `ok` | always | The exit code is 0. |
| `workflows` | always | The names of the workflows found, in order. |
| `files` | `--out` | One entry per file. `path` is the output directory as given, joined with the file name, with `/`. |
| `files[].status` | `--out` | Writing: `written`, `unchanged`, `removed`. With `--check`: `unchanged`, `missing`, `changed`, `leftover`. |
| `fix` | `--check`, when stale | The command that brings the directory up to date. |
| `strict` | `--strict`, `--max-unknown`, `--max-unlabeled` | Per workflow: `ok`, `steps` (nodes other than start, end and decision), and the `unknown` and `unlabeled` findings, each `{ id, label, reason, loc: { file, line, endLine } }`. |

`--json` sets the format to `json`. Give `--format` as well to write other files and still get the JSON report: `--out docs/workflows --format mermaid --json`. Without `--out` or `--strict`, `--json` with a `--format` other than `json` is a usage error, because stdout cannot be both.

## check: is the committed diagram stale

Commit the diagrams next to the code, then let CI fail when someone changes a workflow and forgets to regenerate them:

```sh
npx workflow-steps src/workflows --out docs/workflows            # locally, then commit docs/workflows
npx workflow-steps src/workflows --out docs/workflows --check    # in CI
```

`--check` runs the same analysis with the same options, builds the files in memory, and compares them with the directory. It writes nothing. A file is stale when it is:

- `missing`: a workflow has no file yet,
- `changed`: the file differs from what would be written,
- `leftover`: the file belongs to the tool (see the markers above), but no workflow produces it any more.

Files without the marker, or with another extension, are never stale. A README or a hand-drawn diagram in the same directory is fine. Line endings do not count, so a checkout with CRLF line endings passes. With `--workflow`, only the named workflows' files are compared.

When a file is stale, stderr names each one and prints the command to fix it: the same command line without `--check`.

```
stale  docs/workflows/cart.mmd: changed
stale  docs/workflows/oldFlow.mmd: no workflow produces it any more
2 stale files in docs/workflows. To update, run: npx workflow-steps src/workflows --out docs/workflows
```

The exit code is 1 when any file is stale, and 1 when no workflow was found. `--check` without `--out` is a usage error (exit 2).

The JSON files include the generator version, so upgrading workflow-steps makes `.json` files stale. The Mermaid, markdown and html files change only when the diagram does (or when a new version draws it differently).

## diff

<!-- diff lane: fill in -->

## mcp

<!-- mcp lane: fill in, or link to mcp.md -->
