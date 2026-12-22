The text and settings for the GitHub repo page (About box, topics, social preview, labels). Set by hand on github.com/OWNER/workflow-steps.

## Description

Long (298 characters, limit 350):

> Reads Temporal TypeScript workflow code and draws each workflow as a step diagram: Mermaid, a JSON step graph, Markdown or an HTML page. Static analysis: nothing is run. It also fails CI on stale diagrams, posts a workflow diff on pull requests, and has an MCP server. Not affiliated with Temporal.

Short (106 characters, for places that cut at 120):

> Step diagrams of Temporal TypeScript workflows, read from source by static analysis. Mermaid and JSON out.

The About box shows the description in full. Use the short one there; it reads well in search results and link previews.

## Website

`https://www.npmjs.com/package/workflow-steps`

## Topics (19)

```
temporal, temporalio, temporal-io, temporal-workflow, durable-execution, workflow, workflow-visualization, workflow-diagram, mermaid, flowchart, diagram-generator, code-visualization, static-analysis, typescript, cli, github-action, mcp-server, model-context-protocol, developer-tools
```

Repos per topic on GitHub on 2026-12-22, from the search API: temporal 1380, temporalio 106, temporal-io 19, temporal-workflow 19, durable-execution 1203, workflow-visualization 42, workflow-diagram 13, mermaid 3777, flowchart 1267, diagram-generator 217, code-visualization 598, static-analysis 15911, github-action 5553, mcp-server 60513, model-context-protocol 59451. `temporal` is shared with time-series projects; `temporalio` is the precise one. `temporal-typescript` has no repos, so it is left out. GitHub allows 20 topics.

## Social preview

Settings, General, Social preview. GitHub wants PNG, JPG or GIF under 1 MB, 1280 x 640 for best results.

No committed image fits. Both are tall: `docs/assets/money-transfer.png` is 983 x 3111, `docs/assets/money-transfer-diff.png` is 1176 x 3500. Make a 1280 x 640 image from the top part of `docs/assets/money-transfer.png` (Start, the fraud check, the review wait) on white, with the name `workflow-steps` on the left. Do not commit it, or commit it outside `docs/` so it does not ship in the npm tarball.

## Issue labels

| Label | For |
|---|---|
| `wrong-diagram` | a step, branch or edge that is missing, extra or in the wrong place |
| `missed-workflow` | a workflow not listed, or client or worker code listed as one |
| `unknown-step` | an `unknown` that could have been resolved, or one that should be there and is not |
| `label` | a step named badly (comment picked up, empty name) |
| `diff` | the `diff` command or the pull request comment |
| `action` | the GitHub Action |
| `mcp` | the MCP server |
| `docs` | a docs error |
| `needs-repro` | waiting for the smallest workflow that shows it |
| `good first issue` | GitHub's own, for small fixes |

An issue template that asks for the smallest workflow source, the command, and the expected and actual Mermaid would save a round trip. The README already asks for that.
