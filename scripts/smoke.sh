#!/bin/sh
# What a stranger gets: pack the package, install the tarball into an empty directory,
# and use it the way the README says. Nothing is published.
#
#   sh scripts/smoke.sh [npm|pnpm] [--typescript-matrix]
#
# Uses the `node` on PATH. To try another Node, put its bin directory first on PATH.
# Needs network access to the npm registry (for typescript).

set -eu

PM=${1:-npm}
MATRIX=${2:-}
REPO=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d "${TMPDIR:-/tmp}/workflow-steps-smoke.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
FAILED=0

ok() { echo "  ok    $1"; }
fail() { echo "  FAIL  $1"; FAILED=1; }
expect() { # label, command...
  label=$1; shift
  if "$@" >"$WORK/last.out" 2>&1; then ok "$label"; else fail "$label"; sed 's/^/        /' "$WORK/last.out" | head -20; fi
}
same() { # label, file a, file b
  if cmp -s "$2" "$3"; then ok "$1"; else fail "$1"; diff "$2" "$3" | head -20 | sed 's/^/        /'; fi
}

install() { # dir, packages...
  dir=$1; shift
  if [ "$PM" = pnpm ]; then (cd "$dir" && pnpm add "$@" >"$WORK/install.log" 2>&1)
  else (cd "$dir" && npm install --no-audit --no-fund "$@" >"$WORK/install.log" 2>&1); fi || { cat "$WORK/install.log"; exit 1; }
}

consumer() { # name: an empty project with the fixtures as its workflow code
  dir="$WORK/$1"
  mkdir -p "$dir/src"
  cp -R "$REPO/test/fixtures/temporal" "$dir/src/workflows"
  printf '{ "name": "consumer", "version": "1.0.0", "private": true }\n' >"$dir/package.json"
  echo "$dir"
}

echo "workflow-steps smoke test: $PM $($PM --version), node $(node --version)"

(cd "$REPO" && npm pack --silent --pack-destination "$WORK" >/dev/null)
TGZ=$(ls "$WORK"/workflow-steps-*.tgz)

# What the repo's own build prints for the fixtures: every installed copy must match it.
REF=$(consumer reference)
(cd "$REF" && node "$REPO/dist/cli.js" src/workflows >"$WORK/expected.mmd" 2>/dev/null)

# ── Installed as a dependency ──
APP=$(consumer app)
install "$APP" "$TGZ" typescript@~5.9.3 @types/node@^20
cd "$APP"
expect "the bin is executable" test -x node_modules/workflow-steps/dist/cli.js
expect "the bin keeps its shebang" sh -c 'head -1 node_modules/workflow-steps/dist/cli.js | grep -qx "#!/usr/bin/env node"'
if [ "$PM" = pnpm ]; then RUN="pnpm exec"; else RUN="npx --no-install"; fi
$RUN workflow-steps src/workflows >"$WORK/got.mmd" 2>"$WORK/got.err" || true
same "workflow-steps src/workflows prints the expected Mermaid" "$WORK/expected.mmd" "$WORK/got.mmd"
expect "--version prints the package version" sh -c "$RUN workflow-steps --version | grep -qx $(node -p "require('$REPO/package.json').version")"
expect "--out writes the diagrams" $RUN workflow-steps src/workflows --out docs/workflows
expect "--check passes right after" $RUN workflow-steps src/workflows --out docs/workflows --check
echo "%% edited" >>docs/workflows/cart.mmd
expect "--check fails on an edited diagram" sh -c "! $RUN workflow-steps src/workflows --out docs/workflows --check"
expect "--format html writes index.html" sh -c "$RUN workflow-steps src/workflows --out site --format html && grep -q '<!doctype html>' site/index.html"
expect "an unknown flag is exit 2" sh -c "$RUN workflow-steps src --nope; test \$? -eq 2"

cat >esm.mjs <<'EOF'
import { analyseSource, toMermaid, GENERATOR } from "workflow-steps";
import { analyseFiles } from "workflow-steps/node";
import { withStepSummary } from "workflow-steps/summary";
import schema from "workflow-steps/ir.schema.json" with { type: "json" };
const ir = analyseFiles({ paths: ["src/workflows/money-transfer.ts"] });
if (ir.workflows[0].name !== "moneyTransfer") throw new Error("analyseFiles");
if (!toMermaid(analyseSource(`import { sleep } from "@temporalio/workflow"; export async function w() { await sleep("1 day"); }`).workflows[0]).includes("Wait 1 day")) throw new Error("analyseSource");
if (withStepSummary("x").summary !== "x" || !GENERATOR.version || !schema.$schema) throw new Error("exports");
EOF
expect "ESM import of the main entry and the node, summary and schema subpaths" node esm.mjs

cat >cjs.cjs <<'EOF'
const { analyseSource, GENERATOR } = require("workflow-steps");
const { analyseFiles } = require("workflow-steps/node");
const { withStepSummary } = require("workflow-steps/summary");
if (!analyseSource || !analyseFiles || !withStepSummary || !GENERATOR.version) throw new Error("missing exports");
EOF
if node cjs.cjs >"$WORK/cjs.out" 2>&1; then ok "require() from CommonJS works on node $(node --version)"
else echo "  note  require() from CommonJS does not work on node $(node --version): $(grep -m1 -E 'Error|error' "$WORK/cjs.out")"; fi

cat >dynamic.cjs <<'EOF'
(async () => {
  const { analyseSource } = await import("workflow-steps");
  const { analyseFiles } = await import("workflow-steps/node");
  if (!analyseSource || !analyseFiles) throw new Error("missing exports");
})().catch((e) => { console.error(e); process.exit(1); });
EOF
expect "await import() from CommonJS" node dynamic.cjs

cat >types.ts <<'EOF'
import { analyseSource, toMermaid, type StepsIR, type Workflow } from "workflow-steps";
import { analyseFiles, type AnalyseFilesOptions } from "workflow-steps/node";
import { withStepSummary } from "workflow-steps/summary";
const opts: AnalyseFilesOptions = { paths: ["src"] };
const ir: StepsIR = analyseFiles(opts);
const wf: Workflow | undefined = analyseSource("").workflows[0];
const text: string = wf ? toMermaid(wf, { direction: "LR" }) : "";
const s: { summary: string } = withStepSummary("x");
// @ts-expect-error: the IR has no such field
ir.nope;
export { text, s };
EOF
printf '{ "compilerOptions": { "module": "nodenext", "moduleResolution": "nodenext", "strict": true, "noEmit": true, "types": ["node"] }, "files": ["types.ts"] }\n' >tsconfig.json
expect "types resolve for all subpaths (tsc --noEmit, nodenext)" node node_modules/typescript/bin/tsc -p tsconfig.json

# ── One-off, without installing into a project ──
ONE=$(consumer oneoff)
rm "$ONE/package.json"
cd "$ONE"
if [ "$PM" = pnpm ]; then pnpm --package="$TGZ" dlx workflow-steps src/workflows >"$WORK/got.mmd" 2>"$WORK/got.err" || true
else npm exec --yes --package="$TGZ" -- workflow-steps src/workflows >"$WORK/got.mmd" 2>"$WORK/got.err" || true; fi
same "one-off run from the tarball ($PM exec / dlx)" "$WORK/expected.mmd" "$WORK/got.mmd"

# ── The consumer already has TypeScript 7, which has no compiler API ──
TS7=$(consumer ts7)
install "$TS7" typescript@7 "$TGZ"
cd "$TS7"
nested=$(node -e 'const p=require("path"),fs=require("fs");const d=fs.realpathSync("node_modules/workflow-steps");console.log(require(require.resolve("typescript/package.json",{paths:[d]})).version)')
top=$(node -p 'require("typescript/package.json").version')
case "$top:$nested" in 7.*:[56].*) ok "TypeScript $top at the top, workflow-steps gets its own $nested";; *) fail "TypeScript top $top, nested $nested";; esac
if [ "$PM" = pnpm ]; then pnpm exec workflow-steps src/workflows >"$WORK/got.mmd" 2>"$WORK/got.err" || true
else npx --no-install workflow-steps src/workflows >"$WORK/got.mmd" 2>"$WORK/got.err" || true; fi
same "with TypeScript 7 in the project, the output is unchanged" "$WORK/expected.mmd" "$WORK/got.mmd"

# ── TypeScript versions inside the allowed range ──
if [ "$MATRIX" = --typescript-matrix ]; then
  for v in 5.0.4 5.4.5 5.9.3 6.0.3; do
    d=$(consumer "ts-$v")
    if [ "$PM" = pnpm ]; then printf 'overrides:\n  typescript: "%s"\n' "$v" >"$d/pnpm-workspace.yaml"
    else printf '{ "name": "c", "version": "1.0.0", "private": true, "overrides": { "typescript": "%s" } }\n' "$v" >"$d/package.json"; fi
    install "$d" "$TGZ"
    cd "$d"
    used=$(node -e 'const fs=require("fs");const d=fs.realpathSync("node_modules/workflow-steps");console.log(require(require.resolve("typescript/package.json",{paths:[d]})).version)')
    node node_modules/workflow-steps/dist/cli.js src/workflows >"$WORK/got.mmd" 2>"$WORK/got.err" || true
    if [ "$used" = "$v" ]; then same "TypeScript $v gives the same output" "$WORK/expected.mmd" "$WORK/got.mmd"; else fail "TypeScript $v was not installed (got $used)"; fi
  done
fi

if [ "$FAILED" = 0 ]; then echo "smoke test passed"; else echo "smoke test FAILED"; fi
exit "$FAILED"
