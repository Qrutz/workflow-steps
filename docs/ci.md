# In CI

Two uses, both for GitHub Actions, both through the action in this repository (`action.yml`) or with plain commands.

1. **Stale check.** Fail the build when the diagrams committed to the repository no longer match the code.
2. **Pull request diff.** One comment on the pull request that says what changed in each workflow, in words and as a picture, and is kept up to date as commits arrive.

Copy-paste workflows are in [`examples/github/`](../examples/github).

`OWNER/workflow-steps` on this page is a placeholder. The repository is not published yet, so `uses: OWNER/workflow-steps@v0` does not resolve to anything today. Once it is published, replace `OWNER` with the account it is published under. Until then use the plain commands, which need only the npm package.

## The shortest way: one step, no action

The stale check is a single step:

```yaml
- uses: actions/checkout@v4
- run: npx --yes workflow-steps@0.1.0 src/workflows --out docs/workflows --check
```

Nothing is written. The files that would be written are compared with the committed ones, and the step fails when one is missing or different. To fix a failure, run the same command without `--check` and commit the result.

Pin the version, as above, and use the same version locally. The output of a newer version can differ in a label or a shape, and the check compares bytes: with an unpinned version the build can fail on a day when nobody touched a workflow.

The pull request comment without the action is [`examples/github/workflow-diff-without-action.yml`](../examples/github/workflow-diff-without-action.yml): `npx` and `gh api` in one step.

## The pull request diff

```yaml
name: Workflow diff
on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  diff:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: OWNER/workflow-steps@v0
        with:
          paths: src/workflows
```

What it does on each run:

1. Fetches the base commit of the pull request if the checkout does not have it.
2. Runs `workflow-steps diff --base <base sha> <paths> --format markdown --exit-code`. The other side is the checked-out working tree.
3. Appends the Markdown to the job summary.
4. Looks for its own comment on the pull request: a comment by `github-actions[bot]` whose first line is `<!-- workflow-steps-diff -->`. If there is one, it is updated. If there is none and something changed, one is posted.

The comment format is described in [cli.md](cli.md#--format-markdown).

### When nothing changed

No comment is posted. If an earlier run did post one, it is updated to say "No step changes", and not deleted. A reader who saw the earlier comment can then see that the change was taken back, and the comment thread keeps its place.

### Permissions

The job needs `pull-requests: write` to post and update the comment, and `contents: read` to check out. Without the first, the comment fails, the action prints a warning that names the permission, and the job still passes. The diff is in the job summary either way.

### The base commit

`actions/checkout` fetches one commit by default, so the base of the pull request is not there. (A checkout made with `filter: blob:none` is a different case and needs nothing: the commit is there, and the diff fetches the file contents it reads.) Either of these works:

- Do nothing. The action runs `git fetch --no-tags --depth=1 origin <base sha>` when the commit is missing. One commit is enough, because each side is read as a whole tree.
- Set `fetch-depth: 0` on `actions/checkout`. Use this if other steps need history anyway.

If you run the CLI yourself in a shallow clone without the base, it exits 2 and prints the `git fetch` command to run.

### Which two commits are compared

With the default checkout, the working tree on a `pull_request` event is the pull request merged into its base. The action compares that with the base commit, so the diff is what merging would change.

If you check out the head of the branch instead (`ref: ${{ github.event.pull_request.head.sha }}`), and the base branch has moved on since the branch was cut, the changes on the base branch show up backwards. In that case run the CLI yourself with `--merge-base`, which compares from the common ancestor, and use `fetch-depth: 0` so the ancestor can be found.

### Pull requests from forks

A `pull_request` run for a fork gets a read-only token, whatever `permissions` says. The action sees that the head repository is not this repository, does not try to comment, prints a notice, and writes the job summary only. The job passes.

Do not switch to `pull_request_target` to get a write token. That event runs with the base repository's secrets, and with `--config` pointing at a `.js` or `.ts` file the tool imports code from the checkout.

Dependabot pull requests also get a read-only token. The comment fails, a warning is printed, and the job passes.

## The stale check

```yaml
- uses: actions/checkout@v4
- uses: OWNER/workflow-steps@v0
  with:
    mode: check
    paths: src/workflows
    out: docs/workflows
```

This runs `workflow-steps <paths> --out <out> --check`, the same command as the one-step version at the top of this page. See [cli.md](cli.md).

`mode: both` runs the diff and then the check. On a push, where there is no pull request, the diff is skipped with a notice and the check still runs.

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `paths` | required | Files or directories that hold workflow code, separated by spaces or newlines. A path cannot contain a space. |
| `mode` | `diff` | `diff`, `check` or `both`. |
| `out` | | The directory with the committed diagrams. Needed for `check`. |
| `version` | | An npm version of `workflow-steps` to run with `npx`. Empty: build from the action's own commit. |
| `project` | | A tsconfig.json, for `paths` aliases. |
| `config` | | An adapter config file. |
| `comment` | `true` | `false` writes the job summary only. |

## Where the CLI comes from

By default the action builds the CLI from its own checkout. `uses: OWNER/workflow-steps@v0` makes GitHub download this repository at that tag; the action runs `npm ci --ignore-scripts` and `npm run build` there, once per job, and then runs `node dist/cli.js`. The code that runs is the code at the tag you pinned, and it does not depend on an npm release existing or matching.

With `version: 0.1.0` the action runs `npx --yes workflow-steps@0.1.0` instead and builds nothing. This is quicker, and it is what the plain-command example uses. It needs that version to be on npm.

Both need Node 20 or later, and `git`, `gh` and `jq` for the diff. GitHub-hosted runners have all four.

## Without the action

The two plain versions are at the top of this page. On other CI systems the CLI is the whole interface: `diff --base <ref> --format markdown` writes the comment body to stdout, `--exit-code` says whether anything changed, and the first line of the body is the marker to find the comment by.

## Safety

- Inputs and event data reach the scripts as environment variables. Nothing from the event (a branch name, a title) is pasted into shell. `paths` is split into words and passed as arguments, never evaluated.
- The tool parses source. It does not run the workflow code it reads. The one exception is `--config` with a `.js` or `.ts` file, which is imported.
- Labels in the comment come from source comments in the pull request. They are printed as code spans, so they cannot mention a user or add links or HTML.
- The default build uses `npm ci --ignore-scripts`: no install script of a dependency runs.

## What has been tested, and what has not

The action has not run on GitHub. Nothing in this repository has been pushed.

Tested here, by `test/diff.ts`, which takes the `run:` scripts out of `action.yml` and runs them with bash against a local repository with two branches, a shallow clone of it, and a fake `gh` on the `PATH`:

- The base commit is fetched into a shallow clone, and the diff then runs.
- First run posts one comment. A later run updates the comment it finds by the marker, and leaves a comment by another user alone.
- Nothing changed: no comment, or the old one updated.
- A fork, a token that cannot comment, `comment: false`, a push event: no failure, the right notice or warning, the job summary written.
- A failing diff fails the step and posts nothing.
- A hostile `paths` value does not run.
- The check step: diagrams written with `--out`, the step passes; the code changes, the step exits 1.
- A partial clone (`--filter=blob:none`) of the local repository: the diff fetches the file contents it needs and runs.
- Mode and version are validated. The build-from-checkout path was run by hand against a copy of this repository: `npm ci --ignore-scripts`, `npm run build`, then the built CLI.

Not tested:

- Anything that needs GitHub: that the composite action loads, that `if:` on the steps reads `inputs.mode` as written, the real `gh api` calls and their pagination, the real shape of the comment list, the read-only token on forks, how the comment and the Mermaid blocks render in a pull request.
- `npx workflow-steps@<version>`: the package is not on npm yet.
- Windows and macOS runners. The scripts are bash and were run on macOS only.

The Mermaid output was parsed and rendered with Mermaid 12.4 (mermaid-cli 12.2) locally, on a light and a dark background. GitHub's renderer is close to that and not identical.
