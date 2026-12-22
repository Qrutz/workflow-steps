Where to list the MCP server and what to paste: the official MCP registry first, then directories. The owner submits each by hand, after `npm publish`.

The same text for every listing:

- Name: `workflow-steps`
- One line (81 characters, the `description` in `server.json`): Step diagrams of Temporal TypeScript workflows, read from source. Nothing is run.
- Longer: Reads Temporal TypeScript workflow code and returns each workflow as a step diagram (Mermaid or a JSON step graph). Three read-only tools: `analyse`, `check` (are committed diagrams stale) and `diff` (what changed in a workflow between two git commits). Local stdio server. It reads files the client names and does not run them, write files or reach the network.
- Install: `npx -y workflow-steps mcp`
- Claude Code: `claude mcp add workflow-steps -- npx -y workflow-steps mcp`
- Repository: `https://github.com/OWNER/workflow-steps`
- Language TypeScript. Local. Licence Apache-2.0. Not affiliated with Temporal.

## 1. Official MCP Registry (registry.modelcontextprotocol.io)

Verified on 2026-12-22 against modelcontextprotocol.io/registry/quickstart and /registry/authentication. The registry is in preview; it stores metadata only and does not review entries.

Before:

1. `OWNER` replaced in `server.json` (`name`, `repository.url`) with the GitHub user or organisation. With GitHub login the name must start with `io.github.<owner>/`. A custom prefix such as `com.example/` needs DNS verification instead.
2. `OWNER` replaced in `mcpName` in `package.json` too. It must equal `name` in `server.json`. The registry checks it on the published npm package, so it has to be in the version you publish.
3. `version` and `packages[0].version` in `server.json` equal the npm version. `description` at most 100 characters (it is 81).
4. `npm publish` done. The registry holds metadata only, so the package must be on npm first.

`server.json` stays in the repository. It is not in the npm tarball and does not need to be: `mcp-publisher` reads it from the repo root. (These notes used to be a "For maintainers" section at the end of `docs/mcp.md`; they moved here so the shipped docs are for users only.)

```sh
brew install mcp-publisher            # or the release binary from github.com/modelcontextprotocol/registry
cd "$REPO"            # the repo root
mcp-publisher validate
mcp-publisher login github            # device flow: github.com/login/device and a code
mcp-publisher publish
curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.<owner>/workflow-steps"
```

Namespace rule: with GitHub login the name must start with `io.github.<owner>/`. If `<owner>` is a personal account, the steps above work. If it is an **organisation**: you must be an Owner of it, and `mcp-publisher login github` cannot publish to an org namespace today (registry issue #1468). Use `mcp-publisher login github --token <PAT>` with a classic PAT that has `read:org`, or a fine-grained PAT with Organization permissions, Members, Read-only. Or publish from GitHub Actions (OIDC), as in modelcontextprotocol.io/registry/github-actions.

On each new version: bump both versions in `server.json`, `npm publish`, then `mcp-publisher publish` again. The registry documents a GitHub Actions workflow that publishes on each release (modelcontextprotocol.io/registry/github-actions).

## 2. Glama (glama.ai/mcp/servers)

Verified on 2026-12-22 against glama.ai/mcp/faq. Glama copies only remote (Streamable HTTP) servers from the official registry, so a stdio server has to be added by hand.

- Open glama.ai/mcp/servers, "Add MCP Server". Give the repository URL, the name and the one-line description above.
- To manage the listing, sign in with GitHub and open the listing's `/admin` page. For a repo owned by an organisation, Glama asks for a `glama.json` at the repo root: `{ "$schema": "https://glama.ai/mcp/schemas/server.json", "maintainers": ["<your-github-username>"] }`. That puts a username in the repo; skip it if the repo is personal.
- The punkpeye awesome list (see [07](07-agent-discoverability.md)) requires a Glama listing, so do this first.

## 3. mcp.so

Partly verified on 2026-12-22: the submit page (mcp.so/submit) has a type choice (pick "MCP Server"), "Repository URL" (required, a public GitHub URL) and "Name". It says it fetches the description and install config from the README. Whether it needs a login: not verified.

## 4. mcpservers.org (also feeds wong2/awesome-mcp-servers)

Verified on 2026-12-22: wong2/awesome-mcp-servers says "We do not accept PRs" and points to mcpservers.org/submit. The form asks for: Server Name, Category, Short Description, Repository URL, Official MCP Registry Name (optional), remote support (leave unticked), Contact Email, and a plan. Pick the free plan (review within 2 weeks). The $39 plan is not needed. Category: **Development**. Registry name: `io.github.<owner>/workflow-steps`. The contact email is yours to choose.

## 5. PulseMCP

Not verified. Third-party guides say PulseMCP copies servers from the official registry about weekly, and its submit page (pulsemcp.com/submit) was reported as paused. Publish to the official registry and check pulsemcp.com a week later before doing anything there.

## Not for this server

- The Claude Connectors Directory: it takes remote servers, and this is a local stdio server. Not re-checked.
- modelcontextprotocol/servers on GitHub: its README now holds only the reference servers and points to the registry for everything else. Do not open a PR there.
