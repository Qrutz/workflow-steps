// The command line, run as a child process. Offline.

import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { analyseSource, toJSON, parseDuration } from "../src/index.js";
import type { StepsIR } from "../src/index.js";
import { check, done, section } from "./harness.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");

const PRELUDE = `import { proxyActivities } from "@temporalio/workflow";
import type * as activities from "./activities";
const { charge, refund, ship, notify, audit } = proxyActivities<typeof activities>({ startToCloseTimeout: "1 minute" });
const acts = proxyActivities<typeof activities>({ startToCloseTimeout: "1 minute" });`;
const ir = (body: string): StepsIR => analyseSource(`${PRELUDE}\nexport async function main(input: any) {\n${body}\n}`, {});

// ─── CLI ─────────────────────────────────────────────────────────────────────────

section("cli");
{
  const cli = (args: string[]) => spawnSync(process.execPath, [...process.execArgv, join(pkg, "src/cli.ts"), ...args], { cwd: pkg, encoding: "utf8" });
  const json = cli(["test/fixtures/temporal/versioned.ts"]);
  const parsed = json.status === 0 ? (JSON.parse(json.stdout) as StepsIR) : null;
  check("a file prints the IR as JSON", parsed?.workflows[0]?.name === "fulfilOrder" && parsed.workflows[0].nodes[0]?.loc.file === "test/fixtures/temporal/versioned.ts", json.stderr || json.stdout.slice(0, 300));
  const mmd = cli(["test/fixtures/temporal", "--format", "mermaid", "--workflow", "cart"]);
  check("--format mermaid --workflow prints one diagram", mmd.status === 0 && /^%% workflow: cart\nflowchart TD\n/.test(mmd.stdout) && (mmd.stdout.match(/flowchart/g) ?? []).length === 1, mmd.stderr);
  const md = cli(["test/fixtures/temporal/versioned.ts", "--format=markdown", "--direction", "LR"]);
  check("--format markdown wraps it in a fenced block", md.status === 0 && /```mermaid\nflowchart LR\n/.test(md.stdout), md.stdout.slice(0, 200));
  const out = mkdtempSync(join(tmpdir(), "workflow-steps-"));
  const written = cli(["test/fixtures/temporal", "--out", out, "--format", "mermaid"]);
  check("--out writes one file per workflow", written.status === 0 && readdirSync(out).filter((f) => f.endsWith(".mmd")).length === 9, written.stderr);
  const cfg = cli(["test/fixtures/temporal/acme-order.ts", "--config", "test/fixtures/temporal/acme.config.json", "--format", "mermaid"]);
  check("--config loads adapter rules", cfg.status === 0 && /Reserve the stock/.test(cfg.stdout), cfg.stderr);
  const bad = cli(["test/fixtures/temporal/polling.ts", "--check"]);
  check("--check exits 1 when a workflow has unknown nodes, and names them", bad.status === 1 && /FAIL exportDataset: .* 2 unknown/.test(bad.stderr) && /polling\.ts:\d+ +Activity chosen at run time/.test(bad.stderr), bad.stderr);
  const good = cli(["test/fixtures/temporal/versioned.ts", "--check"]);
  check("--check exits 0 when every workflow is clean", good.status === 0 && /ok {3}fulfilOrder/.test(good.stderr), good.stderr);
  check("--max-unknown raises the bar; --max-unlabeled lowers it", cli(["test/fixtures/temporal/polling.ts", "--check", "--max-unknown", "2"]).status === 0 && cli(["test/fixtures/temporal/versioned.ts", "--check", "--max-unlabeled", "0"]).status === 1);
  const a = join(out, "a.json"); const b = join(out, "b.json");
  writeFileSync(a, toJSON(ir(`await charge(1); await ship(1);`)));
  writeFileSync(b, toJSON(ir(`await charge(1); if (input.gift) { await acts.wrap(1); } await ship(1);`)));
  const diff = cli(["diff", a, b, "--exit-code"]);
  check("diff lists added steps and can fail the build", diff.status === 1 && /\+ Wrap +\[activity\] main\/activity:wrap#1/.test(diff.stdout) && /\+ Gift set\? +\[decision\]/.test(diff.stdout), diff.stdout);
  check("diff of a file with itself says so", /No step changes/.test(cli(["diff", a, a]).stdout));
  check("a missing path is exit 2 with a sentence", cli(["nope.ts"]).status === 2 && /no such file/.test(cli(["nope.ts"]).stderr));
  check("--help prints usage", /Usage/.test(cli(["--help"]).stdout));
  check("the CLI source has a shebang for the bin entry", readFileSync(join(pkg, "src/cli.ts"), "utf8").startsWith("#!/usr/bin/env node"));
  check("parseDuration reads what Temporal's Duration accepts", parseDuration("2 days") === 172_800_000 && parseDuration("1.5h") === 5_400_000 && parseDuration("30s") === 30_000 && parseDuration("soon") === null);
}

done();
