# The MCP server

`workflow-steps mcp` starts a [Model Context Protocol](https://modelcontextprotocol.io) server on stdio.
An agent such as Claude Code, Claude Desktop, Cursor or VS Code can then call three tools: `analyse`, `check` and `diff`.
Each tool runs the same code as the command line and returns what the command line prints, so the results match [cli.md](cli.md).

## What it does not do

- It does not run your code. It parses source files. The one exception is a `.js` or `.ts` adapter config, which the command line imports; the MCP server refuses those and accepts only `.json` configs.
- It does not write files. There is no way to pass `--out` for writing through MCP. `check` compares against files on disk and changes nothing.
- It does not reach the network. `diff` with `base` reads git history from the local repository.
- It does not keep state between calls, start background work or send notifications.
- It reads any file the client names, with the permissions of the user who started it. Use it on code you are willing to let the agent read.

## Set it up

All of these start the server with `npx`, which needs Node.js 20 or later.
Pin a version (`workflow-steps@0.1.0`) if you want the same server every time.

### Claude Code

```sh
claude mcp add workflow-steps -- npx -y workflow-steps mcp
```

Add `--scope project` before the name to store it in `.mcp.json` in the repository, so everyone on the project gets it.

### Claude Desktop

Settings, Developer, Edit Config. The file is `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS and `%APPDATA%\Claude\claude_desktop_config.json` on Windows. Restart Claude Desktop after saving.

```json
{
  "mcpServers": {
    "workflow-steps": {
      "command": "npx",
      "args": ["-y", "workflow-steps", "mcp"]
    }
  }
}
```

Claude Desktop starts servers outside any project, so give the tools absolute paths, or an absolute `cwd`.

### Cursor

`.cursor/mcp.json` in the project, or `~/.cursor/mcp.json` for every project:

```json
{
  "mcpServers": {
    "workflow-steps": {
      "command": "npx",
      "args": ["-y", "workflow-steps", "mcp"]
    }
  }
}
```

### VS Code

`.vscode/mcp.json` in the workspace:

```json
{
  "servers": {
    "workflow-steps": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "workflow-steps", "mcp"]
    }
  }
}
```

Or from a terminal, for your user profile:

```sh
code --add-mcp '{"name":"workflow-steps","type":"stdio","command":"npx","args":["-y","workflow-steps","mcp"]}'
```

### Any other client

Most clients read this shape:

```json
{
  "mcpServers": {
    "workflow-steps": {
      "command": "npx",
      "args": ["-y", "workflow-steps", "mcp"]
    }
  }
}
```

If the package is already a dev dependency of the project, `"command": "node"` with `"args": ["node_modules/workflow-steps/dist/cli.js", "mcp"]` avoids the `npx` lookup.

## Paths

Relative paths in tool arguments resolve against `cwd`. Without `cwd` they resolve against the directory the server was started in, which for Claude Code and VS Code is the project. If results look wrong, pass `cwd`.
`cwd` must be an absolute path to a directory.

## The tools

All three are marked read-only (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`).
A tool result is one or more text blocks. Bad arguments, a missing file or invalid input come back as a result with `isError: true` and the command's error sentence, so the agent can correct the call. An unknown tool name is a JSON-RPC error.

### analyse

Draws each workflow as a diagram of its steps. Use it to understand or explain a workflow.

| Argument | Type | Meaning |
|---|---|---|
| `paths` | string[], required | Files or directories. A directory is walked; tests and `.d.ts` files are skipped. |
| `cwd` | string | Absolute directory that relative paths resolve against. |
| `workflow` | string[] | Only these workflow functions. |
| `format` | `mermaid` (default), `markdown`, `json` | `json` is the step graph, see [ir.md](ir.md). |
| `sites` | boolean | `json` only: keep call-site offsets. Default false. |
| `project` | string | A `tsconfig.json`, to follow `paths` aliases. |
| `config` | string | Adapter rules, a `.json` file. See [adapters.md](adapters.md). |

The result is a summary block, then the output, then the diagnostics if there are any:

```
9 workflows:
- acmeOrder: 1 step, 0 unknown (test/fixtures/temporal/acme-order.ts:7)
- expenseApproval: 11 steps, 0 unknown (test/fixtures/temporal/approval.ts:15)
- exportDataset: 9 steps, 2 unknown (test/fixtures/temporal/polling.ts:18)
...
```

```
%% workflow: moneyTransfer
flowchart TD
  n1(["Start"])
  n2["Check fraud"]
  ...
```

Two things keep the result small enough for an agent's context:

- The step graph leaves out call-site offsets unless `sites` is true. The command line keeps them by default.
- When the output is longer than 60,000 characters, the server returns the summary and a note instead, and the agent can call again with `workflow` set to the names it needs.

### check

Says whether the diagrams committed in a directory still match the code. It runs `workflow-steps <paths> --out <out> --check`, which writes nothing.

| Argument | Type | Meaning |
|---|---|---|
| `paths` | string[], required | Files or directories with workflow code. |
| `out` | string, required | The directory with the committed diagrams. |
| `format` | `mermaid` (default), `markdown`, `json`, `html` | The format of the committed files. |
| `strict` | boolean | Also fail on steps the analyser could not resolve. |
| `cwd`, `workflow`, `project`, `config` | | As for `analyse`. |

The first block is `Check passed: ...` or `Check failed: ...`. A failed check is a normal result, not an error. The blocks after it are what the command printed: the stale or missing files and, with `strict`, the unknown steps and where they are.

### diff

Lists the steps added, removed or changed between two versions. Give either git refs or two step-graph files.

| Argument | Type | Meaning |
|---|---|---|
| `base` | string | Git ref of the old version, for example `main`. Needs `paths`. |
| `head` | string | Git ref of the new version. Default: the working tree. |
| `paths` | string[] | With `base`: files or directories with workflow code. |
| `before`, `after` | string | Instead of git: two step-graph JSON files, for example saved from `analyse` with `format: "json"`. |
| `format` | `markdown` (default), `text`, `json`, `mermaid` | |
| `cwd` | string | As for `analyse`. With `base`, a directory inside the git repository. |

Example result:

```
### order (changed)
- + Gift set?  [decision] `order/decision#1`
- + Wrap  [activity] `order/activity:wrap#1`
- edges: 4 added, 1 removed
```

## Protocol

Newline-delimited JSON-RPC 2.0 on stdin and stdout. Stdout carries protocol messages only; anything for a person goes to stderr. The server exits with code 0 when stdin closes.

It supports these protocol revisions:

| Revision | How a client starts |
|---|---|
| `2026-07-28` | No handshake. Each request carries the version in `_meta`. `server/discover` lists the versions. |
| `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05` | `initialize`, then `notifications/initialized`. |

Methods: `initialize`, `server/discover`, `ping`, `tools/list`, `tools/call`. Other notifications are ignored. JSON-RPC batches are not supported.
The tests drive the server with the official TypeScript SDK client.

## For maintainers

Notes for publishing. None of this has been done.

### Official MCP Registry

The registry at `registry.modelcontextprotocol.io` holds metadata only; the package must be on npm first. It is in preview. Steps, from [the quickstart](https://modelcontextprotocol.io/registry/quickstart):

1. Replace `OWNER` in `server.json` with the GitHub user or organisation. With GitHub login the name must start with `io.github.<owner>/`. A custom prefix such as `com.example/` needs DNS verification instead.
2. Add `"mcpName": "io.github.<owner>/workflow-steps"` to `package.json`. It must equal `name` in `server.json`. The registry checks it on the published npm package, so it has to be in the version you publish.
3. Keep `version` and `packages[0].version` in `server.json` equal to the npm version. `description` is at most 100 characters.
4. `npm publish`.
5. Install the publisher: `brew install mcp-publisher`, or the binary from the `modelcontextprotocol/registry` GitHub releases.
6. `mcp-publisher validate`, then `mcp-publisher login github`, then `mcp-publisher publish`.
7. Check: `curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.<owner>/workflow-steps"`.

The registry documents a GitHub Actions workflow for publishing on each release.

### Other directories

These were read from secondary sources in December 2026 and not checked on each site. Confirm before acting.

- Several directories pull from the official registry, so publish there first.
- Glama (`glama.ai/mcp/servers`) indexes public GitHub repositories on its own. You can sign in with GitHub to claim the listing.
- mcp.so takes submissions through a Submit button on the site or an issue on its GitHub repository.
- PulseMCP reportedly paused manual submissions and asks servers to publish to the official registry.
- Smithery is reported to have shut down its hosting proxy and to continue as a directory. Check its current process.
- The Claude Connectors Directory is for remote servers. This is a local stdio server, so it does not apply.
