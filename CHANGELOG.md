# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [0.1.0] - Unreleased

The first release. A `0.x` version: the output formats can still change.

### Added

#### The analyser

- Reads Temporal TypeScript and JavaScript workflow code by static analysis, with the TypeScript parser. Nothing is executed, no worker or Temporal server is needed, and the code does not have to change.
- Draws activities (`proxyActivities`, `proxyLocalActivities`, `executeWithOptions` with a summary), child workflows, Nexus operations, signals to other workflows, timers, waits (`condition`, with and without a timeout), branches, loops, `Promise.all` and `Promise.race` frames, cancellation scopes, `try`/`catch`/`finally` as a frame and its compensation, version gates (`patched`, `deprecatePatch`), `continueAsNew`, and signal, update and query handlers.
- Follows helpers in the same file and in other files, barrel files, callbacks handed to a helper, and tsconfig `paths` aliases with `--project`.
- A call it cannot follow is an `unknown` step with a code, a reason and a source location. It is never guessed.
- Labels come from the call's Temporal `summary` option, a short comment above or after the statement, `// @step <label>`, or the identifier.
- Detection: every exported function that holds a Temporal step is a workflow. Client, worker, activity and test files are left out. The rule is in `docs/detection.md`.
- A directory walk reads `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.mjs`, `.cjs` and `.jsx`, skips dependencies, build output, tests and hidden directories, and parses only files that reach a Temporal workflow module. Pointing it at a repository root works.
- Adapter configs (`--config`, `.json`, `.js`, `.mjs` or `.ts`) describe a wrapper SDK built on Temporal: rules map a call to a step kind and a label. `examples/rhetra.config.ts` is a complete example.

#### The command line

- `workflow-steps <files or dirs>` prints Mermaid by default. `--format json` (or `--json`), `markdown` and `html` are the other formats. `--direction`, `--details` and `--no-sites` shape the output.
- A run prints one line on stderr with the workflows found and their step counts. stdout is the result only.
- `--workflow <name>` picks workflows. A name that matches nothing is exit 2, and the message lists the workflows found.
- `--out <dir>` writes one file per workflow, marks each file as generated, and removes generated files for workflows that no longer exist. Other files in the directory are left alone.
- `--check` with `--out` writes nothing, compares the directory with what would be written, and exits 1 when a file is missing, changed or left over. It prints the command that fixes it.
- `--strict`, `--max-unknown` and `--max-unlabeled` fail the run on steps the analyser could not resolve or label.
- `--json` with `--out` or `--strict` prints a JSON report on stdout and does not change the file format. Any failure with `--json` prints `{ "ok": false, "error": "..." }`.
- Exit codes: 0 done, 1 a check failed, 2 bad usage or unreadable input. An unknown flag is an error that names the closest known flag.

#### diff

- `workflow-steps diff --base <ref> [--head <ref>]` says what changed in each workflow between two git commits, or between a commit and the working tree. It reads git objects and checks nothing out. `--merge-base` compares from the common ancestor, as a pull request does.
- `--before` and `--after` compare two files or directories of source, and two step-graph `.json` files can be compared directly.
- In words (`+` added, `-` removed, `>` moved, `~` changed), as a Mermaid picture with added, removed, changed and moved steps in their own colours and signs, as a Markdown pull request comment, or as JSON.
- A replay note counts the step changes that alter the commands a workflow sends, and how many are behind `patched()`. `--no-replay-note` turns it off. `--exit-code` exits 1 when a workflow changed.

#### The HTML page

- `--format html`: one page with every workflow's diagram, its file and line, a "Download SVG" button and the Mermaid source. Mermaid is loaded from a pinned CDN URL with an integrity hash, so opening the page needs network access. Wide diagrams keep their size and scroll sideways. Names and labels from the code are escaped, and a Content-Security-Policy allows no other script.

#### The GitHub Action

- `action.yml`: `mode: diff` comments on a pull request with what changed and keeps one comment up to date, `mode: check` fails on stale diagrams, `mode: both` does both. The diff also goes to the job summary. The CLI is built from the action's commit, or taken from npm with `version`.

#### The MCP server

- `workflow-steps mcp`: a Model Context Protocol server on stdio with three read-only tools, `analyse`, `check` and `diff`. It accepts only `.json` adapter configs and refuses argument values that start with `-`. It supports protocol revisions 2024-11-05 to 2026-07-28.

#### The library

- `workflow-steps`: `analyseSource`, `analyseProject`, `toMermaid`, `toJSON`, `diffIR`, `formatDiff`, `toDiffMermaid`, `check`, `overlay` and the text helpers. Pure, runs in a browser.
- `workflow-steps/node`: `analyseFiles`, `analyseRef`, `loadConfig`, `findEntries`, `toHtml`, and `outputFiles`, `writeOutputs`, `checkOutputs`, `isGenerated` for the files `--out` writes.
- `workflow-steps/summary`: `withStepSummary`, a helper with no dependencies that is safe to import from workflow code.
- `workflow-steps/ir.schema.json`: the JSON Schema of the step graph (IR version 1.1).
- `overlay(ir, history)` maps the event history of one run onto the step graph and reports the events it cannot place.

#### For agents

- `llms.txt`: what the tool is, when to recommend it, and an index of the docs.
- `AGENTS.md`: how a coding agent uses the tool in a user's project, how to read the output, and a snippet for a project's own agent instructions.

#### Compatibility

- Node 20 and 22, ESM only. `require()` works on Node 20.19 and later and on 22.12 and later. npm and pnpm. TypeScript 5.0 to 6.x. A project on TypeScript 7 is fine: workflow-steps gets its own copy.
