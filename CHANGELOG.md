# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [0.1.0] - Unreleased

### Added

- The `workflow-steps` command. It prints Mermaid by default. `--format json` (or `--json`), `markdown` and `html` are the other formats.
- `--format html`: one page with every workflow's diagram, drawn in the browser by Mermaid from a pinned CDN URL, with a "Download SVG" button and the Mermaid source. Opening the page needs network access.
- `--out <dir>` writes one file per workflow, marks each file as generated, and removes generated files for workflows that no longer exist.
- `--check` with `--out` compares the directory with what would be written and exits 1 when a file is missing, changed or left over. It prints the command that fixes it.
- `--strict`, `--max-unknown` and `--max-unlabeled` fail the run on steps the analyser could not resolve or label.
- With `--json`, `--out`, `--check` and `--strict` print a JSON report, and failures print `{ "ok": false, "error": "..." }`.
- Pointing the tool at a repository root works. Dependencies, build output, tests and files that never import Temporal are skipped.
- Library functions for the files `--out` writes and for staleness: `outputFiles`, `writeOutputs`, `checkOutputs`, `isGenerated` in `workflow-steps/node`.
- Works on Node 20 and 22, with npm and pnpm, and with TypeScript 5.0 to 6.x. TypeScript 7 in the same project is fine; workflow-steps gets its own copy.
