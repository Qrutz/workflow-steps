# The MCP server

`workflow-steps mcp` starts a [Model Context Protocol](https://modelcontextprotocol.io) server on stdio.
An agent such as Claude Code, Claude Desktop, Cursor or VS Code can then call three tools: `analyse`, `check` and `diff`.
Each tool runs the same code as the command line and returns what the command line prints, so the results match [cli.md](cli.md).

## What it does not do

- It does not run your code. It parses source files. The one exception is a `.js` or `.ts` adapter config, which the command line imports; the MCP server refuses those and accepts only `.json` configs.
- It does not write or delete files. There is no way to pass `--out` for writing through MCP. `check` compares against files on disk and changes nothing, leftover files included.
- An argument value that starts with `-` is refused, so no value can turn into a command-line option. Write such a path as `./-name`.
- It does not reach the network. `diff` with `base` reads commits from the local repository's git objects. Nothing is checked out. Git runs with the fsmonitor hook and lazy fetching turned off, so a repository's own config cannot make it run a program or fetch.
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

VS Code's docs also describe a workspace-root `.mcp.json` with the `mcpServers` shape shown under "Any other client".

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
| `paths` | string[], required | Files or directories. A directory is walked as the command line walks it: see "Which files are read" in [cli.md](cli.md). |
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

Says whether the diagrams committed in a directory still match the code. It runs `workflow-steps <paths> --out <out> --check --format <format> --json`, which compares and writes nothing.

| Argument | Type | Meaning |
|---|---|---|
| `paths` | string[], required | Files or directories with workflow code. |
| `out` | string, required | The directory with the committed diagrams. |
| `format` | `mermaid` (default), `markdown`, `json`, `html` | The format of the committed files: `.mmd`, `.md`, `.json`, or one `index.html`. |
| `strict` | boolean | Also fail on steps the analyser could not resolve. |
| `cwd`, `workflow`, `project`, `config` | | As for `analyse`. |

The first block is `Check passed: ...` or `Check failed: ...`. A failed check is a normal result, not an error. The second block is the JSON report from [cli.md](cli.md#json-reports): each file with its status (`unchanged`, `missing`, `changed`, `leftover`), the `fix` command when something is stale, and with `strict` the unknown steps and where they are. The command's stderr follows.

With `paths: ["src/workflows"]` and `out: "docs/workflows"`, after someone edited one diagram and a workflow was deleted:

```json
{
  "ok": false,
  "workflows": ["fulfilOrder"],
  "files": [
    { "path": "docs/workflows/fulfilOrder.mmd", "status": "changed" },
    { "path": "docs/workflows/oldFlow.mmd", "status": "leftover" }
  ],
  "fix": "npx workflow-steps src/workflows --out docs/workflows --format mermaid --json"
}
```

A file without the tool's marker, such as a README in the same directory, is never stale and never listed.

### diff

Says what changed in each workflow between two versions, in sentences and as a picture, with a note on which changes can break replay of executions that are still open. It runs `workflow-steps diff`; see the diff section of [cli.md](cli.md#diff).

| Argument | Type | Meaning |
|---|---|---|
| `base` | string | Git commit, branch or tag of the old version, for example `main`. `cwd` must be inside the repository. |
| `head` | string | Git ref of the new version. Default: the working tree, uncommitted edits included. |
| `mergeBase` | boolean | With `base`: compare from the common ancestor of base and head, as a pull request does. |
| `paths` | string[] | With `base`: files or directories to compare. Default: the whole repository. |
| `before`, `after` | string | Instead of git: two files or directories of source, or two step-graph `.json` files. |
| `format` | `markdown` (default), `text`, `json`, `mermaid` | `markdown` is sentences and a picture per workflow. `mermaid` is the pictures only. |
| `workflow`, `project`, `config`, `cwd` | | As for `analyse`. |

`markdown` is passed `--max-length 60000`, so the command line drops pictures first to stay under the server's size cap.

Example result, with `format: "markdown"` (the picture is cut here):

````
<!-- workflow-steps-diff -->
### Workflow step changes

**1 workflow changed.**

#### order `b.ts`

- Added branch `Gift set?` after `Charge`, with 1 new step: `Wrap`.

> **Replay:** 1 step change alters the commands this workflow sends. It is not behind `patched()`.

```mermaid
flowchart TD
  n1(["Start"])
  n2["Charge"]
  n3{"+ Gift set?"}:::added
  ...
```
````

## Protocol

Newline-delimited JSON-RPC 2.0 on stdin and stdout. Stdout carries protocol messages only; anything for a person goes to stderr. The server exits with code 0 when stdin closes.

It supports these protocol revisions:

| Revision | How a client starts |
|---|---|
| `2026-07-28` | No handshake. Each request carries the version in `_meta`. `server/discover` lists the versions. |
| `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05` | `initialize`, then `notifications/initialized`. |

Methods: `initialize`, `server/discover`, `ping`, `tools/list`, `tools/call`. Other notifications are ignored. JSON-RPC batches are not supported.
The tests drive the server with the official TypeScript SDK client, from the source and from the built `dist/cli.js`.

## For maintainers

Notes for publishing. None of this has been done.

### Official MCP Registry

The registry at `registry.modelcontextprotocol.io` holds metadata only; the package must be on npm first. It is in preview. Steps, from [the quickstart](https://modelcontextprotocol.io/registry/quickstart):

1. Replace `OWNER` in `server.json` with the GitHub user or organisation. With GitHub login the name must start with `io.github.<owner>/`. A custom prefix such as `com.example/` needs DNS verification instead.
2. Replace `OWNER` in `mcpName` in `package.json` too. It must equal `name` in `server.json`. The registry checks it on the published npm package, so it has to be in the version you publish.
3. Keep `version` and `packages[0].version` in `server.json` equal to the npm version. `description` is at most 100 characters.
4. `npm publish`.
5. Install the publisher: `brew install mcp-publisher`, or the binary from the `modelcontextprotocol/registry` GitHub releases.
6. `mcp-publisher validate`, then `mcp-publisher login github`, then `mcp-publisher publish`.
7. Check: `curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.<owner>/workflow-steps"`.

The registry documents a GitHub Actions workflow for publishing on each release.

### Other directories

Not checked for this page. Their submission steps change often; read each site before acting.

- Some directories (for example Glama, mcp.so and PulseMCP) list servers, and some read from the official registry, so publish there first.
- The Claude Connectors Directory takes remote servers. This is a local stdio server.
