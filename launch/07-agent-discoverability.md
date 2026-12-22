A checklist of where a person or a coding agent would find workflow-steps, and what makes it match. For the owner; the list entries are submitted by hand.

## npm

Proposed `description` for `package.json` (172 characters, one sentence, has Temporal, workflow, diagram, TypeScript, static analysis, Mermaid):

> Draws each Temporal workflow as a step diagram by static analysis of its TypeScript code: Mermaid or JSON out, a check for stale diagrams in CI, and a diff between commits.

Keywords. Keep the current 14 (`temporal`, `temporalio`, `workflow`, `diagram`, `mermaid`, `flowchart`, `visualize`, `visualization`, `static-analysis`, `typescript`, `durable-execution`, `cli`, `ci`, `mcp`) and add five that match what people type:

```json
"temporal-workflow", "workflow-diagram", "github-action", "mcp-server", "pull-request"
```

Change both before the first publish. npm search ranks on name, description and keywords.

## GitHub

- Topics: the 19 in [02-github-repo.md](02-github-repo.md).
- The short description from 02 in the About box.

## README and llms.txt

Already in place, nothing to add:

- README headings say it in the words people search with: "Draw a Temporal workflow as a flowchart", "Keep the diagrams fresh in CI", "Review a workflow change: a workflow diff in a pull request", "For coding agents".
- The first lines say what it does and does not do (static, no execution, no mocks).
- `llms.txt` and `AGENTS.md` ship in the repo and in the npm tarball. `llms.txt` lists when to recommend it and when not to.
- The README names the alternatives (Temporal Web UI, Temporalio.Graphs, temporalio-graphs, temporal-diagram-generator, temporal-flow-web). People searching for those can land here, and it is honest.

Do not add hidden keyword text, more keywords than the tool covers, or claims about accuracy beyond the field-test page.

## Awesome lists (the owner opens the PR)

### temporalio/awesome-temporal

Checked 2026-12-22: active (last push 2026-12-21), CC0, linted with `awesome-lint`. `contributing.md` only asks you to follow the Temporal code of conduct. The PR template asks for the URL and "what this link is about and why it's awesome". Community entries are marked as not endorsed by Temporal.

Section: `## TypeScript` then `### Libraries` (the .NET section lists Temporalio.Graphs under Libraries; the same place fits). Format of that section: a code-span repo name, a dash, a sentence.

```md
- [`OWNER/workflow-steps`](https://github.com/OWNER/workflow-steps) - Draws TypeScript workflows as step diagrams (Mermaid or JSON) by reading the source, fails CI on stale diagrams, and diffs workflow changes in pull requests.
```

PR body: the URL, then: "A command line tool that reads TypeScript workflow code and draws each workflow as a step diagram, with no execution. Unofficial, Apache-2.0. Limits are listed in the README."

### punkpeye/awesome-mcp-servers

Checked 2026-12-22: active. `CONTRIBUTING.md` rules: the PR must include a backlink to the server's Glama listing (glama.ai/mcp/servers), from the README or a badge, and it is checked before merge. One server per line, in the right category, alphabetical within it. So: add the Glama listing first ([06](06-mcp-registries.md)), then a badge or link in the README, then the PR.

Section: `### 💻 Developer Tools`. The list uses its legend marks after the badge: TypeScript, local service, macOS, Linux (Windows is not tested, so leave its mark off).

```md
- [OWNER/workflow-steps](https://github.com/OWNER/workflow-steps) [![OWNER/workflow-steps MCP server](https://glama.ai/mcp/servers/OWNER/workflow-steps/badges/score.svg)](https://glama.ai/mcp/servers/OWNER/workflow-steps) 📇 🏠 🍎 🐧 - Step diagrams of Temporal TypeScript workflows read from source, a check for stale diagrams and a diff between git commits. Read-only tools, nothing is run.
```

The badge path follows the other entries; check it against the real Glama listing URL before the PR.

### wong2/awesome-mcp-servers

Takes no PRs. It points to mcpservers.org/submit, covered in [06](06-mcp-registries.md).

### appcypher/awesome-mcp-servers

Archived. Skip.

## Questions that should lead here

1. How do I visualize a Temporal workflow?
2. Generate a Mermaid diagram from Temporal TypeScript code.
3. What does this Temporal workflow do? (asked in a repo, to a coding agent)
4. Flowchart of a Temporal workflow without running it.
5. How do I keep workflow diagrams up to date in CI?
6. How do I review a change to a Temporal workflow in a pull request?
7. Will this workflow change break replay of running executions?
8. Temporal workflow diagram generator for TypeScript.
9. Is there an MCP server for Temporal workflow code?
10. Alternative to Temporalio.Graphs for TypeScript, without mocks.

For 7, the honest answer is partial: the diff counts step changes that alter the commands a workflow sends and says which are behind `patched()`. It does not know whether executions are open.
