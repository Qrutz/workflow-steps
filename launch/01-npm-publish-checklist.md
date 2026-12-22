The steps, in order, for the first public release: GitHub first, then npm. For the owner, run by hand. Not posted.

Placeholders below: `<owner>` is the GitHub user or organisation, `<email>` the commit email you choose. Run everything from the repo root, here called `$REPO`.

## A. Prepare, locally

### 1. Replace every `OWNER`

`grep -rn OWNER --exclude-dir=node_modules --exclude-dir=dist .` lists these (checked on 2026-12-22):

| File | Line | What |
|---|---|---|
| `package.json` | 4 | `mcpName`: `io.github.OWNER/workflow-steps` |
| `package.json` | 10 | `repository.url` |
| `package.json` | 12 | `homepage` |
| `package.json` | 14 | `bugs.url` |
| `server.json` | 3 | `name`: `io.github.OWNER/workflow-steps` |
| `server.json` | 7 | `repository.url` |
| `README.md` | 153, 198 | `uses: OWNER/workflow-steps@v0` |
| `docs/ci.md` | 26, 75, 100 | `uses: OWNER/workflow-steps@v0` |
| `docs/ci.md` | 8 | the sentence "Replace `OWNER/workflow-steps` with ...": rewrite or delete it by hand |
| `examples/github/workflow-diff.yml` | 21 | `uses:` |
| `examples/github/workflow-steps.yml` | 19 | `uses:` |
| `examples/github/workflow-diagrams-check.yml` | 19 | `uses:` |
| `test/diff.ts` | 401 | a test that **asserts** the examples say `OWNER/workflow-steps@v0`. Replace it too, or `npm test` fails |
| `scripts/render-readme.ts` | 28, 31 | comments only. Optional |
| `launch/*.md` | many | link placeholders in the posts, and the registry steps in `06-mcp-registries.md` (moved there from `docs/mcp.md`). Replace when you post |

The mechanical ones in one go (the `mcpName` and `name` keep the `io.github.` prefix, so the same replace works). GitHub logins are case-insensitive, but the registry name is compared as written, so use the same case in both files:

```sh
perl -pi -e 's/\bOWNER\b/<owner>/g' package.json server.json README.md \
  examples/github/workflow-diff.yml examples/github/workflow-steps.yml \
  examples/github/workflow-diagrams-check.yml test/diff.ts \
  docs/ci.md   # then fix docs/ci.md line 8 by hand
grep -rn OWNER --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=launch .   # expect only what you chose to keep
```

### 2. Fill what is open

- `{{FIELD_NUMBERS}}` in `launch/`, and the line `{{FIELD_LINE}}` in the README (one sentence with a link to `docs/field-test.md`, which must exist by then). `RELEASE_CHECK=1 npx tsx test/readme.ts` fails while the token is still there.
- README, section 3: the sentence "The action has been tested locally and has not yet run on GitHub." Leave it until step B5 has passed, then remove it.
- README, "Not handled yet": check the list against `docs/field-test.md` when the re-test is in.
- `package.json` `description` and `keywords`: done, from the proposal in [07-agent-discoverability.md](07-agent-discoverability.md). They cannot change on npm without a new version.
- `CHANGELOG.md` line 5: `Unreleased` becomes the date.

### 3. Name and version

```sh
npm view workflow-steps        # expect: 404 Not Found. Was 404 on 2026-12-22.
node -p "require('./package.json').version"; grep '"version"' server.json   # all three: 0.1.0
```

Publish as `0.1.0`. It is already in `package.json`, `server.json` (twice), the CHANGELOG and the generated JSON in the README. A `0.x` version says the output format can still change.

### 4. Build and test from clean

```sh
rm -rf node_modules dist
npm ci
npm run typecheck
npm test                # 5 suites, all "checks passed"
npm run smoke           # packs, installs the tarball in temp dirs, runs it. Needs network
sh scripts/smoke.sh pnpm   # optional, if pnpm is installed
npm pack --dry-run
```

What `npm pack --dry-run` showed on 2026-12-22: 77 files, 428.1 kB packed, 834.0 kB unpacked. The two PNGs in `docs/assets` are 289 kB of it; leaving them out (`"!docs/assets/*.png"` in `files`) gives 75 files, 156.7 kB packed, but the README's `<img>` links would then point at nothing inside the tarball. npmjs.com would still show them from GitHub. Check that the list has:

- top level: `AGENTS.md`, `CHANGELOG.md`, `LICENSE`, `NOTICE`, `README.md`, `action.yml`, `llms.txt`, `package.json`
- `dist/`: `.js` and `.d.ts` only, `dist/cli.js` among them, no `.map`
- `docs/` with `docs/assets/*.png`, `examples/`, `schema/ir.schema.json`

and has none of: `src/`, `test/`, `scripts/`, `.github/`, `launch/`, `node_modules/`, any `.tgz`, any `.env`.

### 5. Commit

Commit the changes from steps 1 and 2 before the history step below.

## B. GitHub

### 1. The commit identity

All 42 commits are authored and committed as `Rhetra <noreply@rhetra.invalid>`, a placeholder. GitHub shows such commits with no linked account. That is harmless. If you want them linked, use your GitHub noreply address (Settings, Emails) as `<email>`. Pick one way:

Keep the history, rewrite the identity on every commit (author and committer):

```sh
brew install git-filter-repo
printf 'Rhetra <<email>> Rhetra <noreply@rhetra.invalid>\n' > /tmp/ws-mailmap
git filter-repo --mailmap /tmp/ws-mailmap --force
git log --format='%an <%ae> | %cn <%ce>' | sort -u      # one line, the new identity
```

Or squash everything into one commit:

```sh
git config user.name "Rhetra"; git config user.email "<email>"
git checkout --orphan release
git commit -m "workflow-steps 0.1.0"
git branch -M release main
git log --oneline                                       # one commit
```

Either way, set the identity for later commits: `git config user.name "Rhetra"; git config user.email "<email>"`.
The local tags `field-baseline` and `field-after` mark the field test. Do not push them (the push below names what it pushes).

### 2. Create the repo and push

```sh
gh repo create <owner>/workflow-steps --public --source . --remote origin
git push -u origin main
```

### 3. Description, topics, website

The strings are in [02-github-repo.md](02-github-repo.md):

```sh
gh repo edit <owner>/workflow-steps --description "<short description>" --homepage "https://www.npmjs.com/package/workflow-steps"
gh repo edit <owner>/workflow-steps --add-topic temporal,temporalio,typescript,...   # the list from 02
```

Settings, Social preview: upload the image named in 02.

### 4. Check that CI is green

The push runs `.github/workflows/ci.yml` (Node 20 and 22, tests, smoke with npm and pnpm). `gh run watch`. Fix before going on.

### 5. Run the Action for real, once

It has only been tested against a fake GitHub API. Before telling anyone about it:

```sh
git switch -c try-action
# add .github/workflows/try.yml with: on: pull_request, permissions pull-requests: write,
#   steps: actions/checkout@v4, then  uses: ./  with  paths: examples/money-transfer/src/workflows
cp examples/money-transfer-pr/src/workflows/*.ts examples/money-transfer/src/workflows/
git add -A && git commit -m "Try the action" && git push -u origin try-action
gh pr create --fill --draft
```

Expect one comment that starts with "Workflow step changes" and a Mermaid picture, and the job summary. Push one more commit and check the comment is updated, not duplicated. Then close the PR and delete the branch: `gh pr close --delete-branch`. Now remove the README sentence from step A2 and commit.

### 6. Tags

The action is used as `<owner>/workflow-steps@v0`, so `v0` is a tag that moves to each `0.x` release.

```sh
git tag -a v0.1.0 -m "workflow-steps 0.1.0"
git tag -f v0 v0.1.0^{}
git push origin v0.1.0 v0
```

On a later release: `git tag -f v0 v0.1.1^{} && git push -f origin v0`.

### 7. The release, and the Marketplace (optional)

```sh
gh release create v0.1.0 --title "workflow-steps 0.1.0" --notes-file <(awk '/^## \[0.1.0\]/{f=1;next} /^## \[/{f=0} f' CHANGELOG.md)
```

A public repo is enough for others to use the action. The GitHub Marketplace listing is optional. Per GitHub's docs (read 2026-12-22): public repo, one `action.yml` at the root, an action `name` unique on the Marketplace (no exact match for `workflow-steps` found on the first results page), the Marketplace Developer Agreement accepted, and 2FA on your account. It is done in the web UI only: open `action.yml` on GitHub, "Draft a release", tick "Publish this Action to the GitHub Marketplace", pick a primary category (Continuous integration, or Code quality), and publish. You can do this later on an existing release by editing it.

## C. npm

Push first. The README images are relative paths. npm rewrites them to `raw.githubusercontent.com/<owner>/workflow-steps/HEAD/...` through the `repository` field, so they only show on npmjs.com when the repo is public and pushed.

### 1. Log in

```sh
npm login                # opens the browser. A session lasts about two hours
npm whoami
```

npm now requires 2FA for publishing (or a granular token with bypass-2FA, which you do not need here). Turn on 2FA with a security key or authenticator at npmjs.com, Account, if it is not on.

### 2. Publish

```sh
npm publish --access public      # prepack builds dist first. Asks for 2FA
```

`--access public` is the default for an unscoped name. It does no harm.

`--provenance` does not work from a laptop. npm only signs provenance from a cloud CI runner: GitHub Actions on a GitHub-hosted runner (or GitLab CI), with `permissions: id-token: write`, npm 9.5 or later, and a public `repository` field that matches the GitHub repo exactly, case included. For 0.1.1 and later, set up trusted publishing on npmjs.com (package Settings, Trusted publishing, this repo and a release workflow file). Provenance is then added on its own and no token is stored.

### 3. Verify

```sh
npm view workflow-steps version            # 0.1.0
cd "$(mktemp -d)" && npx -y workflow-steps@latest --version     # 0.1.0
cp -R "$REPO"/examples/money-transfer/src . && npx -y workflow-steps@latest src/workflows | head -5   # starts with "%% workflow: moneyTransfer"
```

Open https://www.npmjs.com/package/workflow-steps: both pictures show, the repository link and the homepage point to `<owner>/workflow-steps`, the keywords are listed.

Then the MCP registry: [06-mcp-registries.md](06-mcp-registries.md). It reads `mcpName` from the published package, so it has to come after this.

## D. When something is wrong after publish

- A version can never be published twice, not even after unpublish. Fix, bump to `0.1.1` in `package.json` and both `version` fields of `server.json`, add a CHANGELOG entry, tag, publish, move `v0`.
- Mark the bad version: `npm deprecate workflow-steps@0.1.0 "Use 0.1.1: <one line on what was wrong>"`.
- Unpublish only for a real mistake (a secret, a broken tarball). Within 72 hours of publishing you can, if no other package depends on it. After 72 hours only if it has no dependents, fewer than 300 downloads last week, and one owner. Unpublishing every version blocks the name for 24 hours. `npm unpublish workflow-steps@0.1.0`.
- A secret in the tarball: rotate the secret first. Unpublishing does not remove copies already downloaded.
