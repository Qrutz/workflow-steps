/** `workflow-steps <files or dirs...>`: analyse, print or write, and the checks. */

import { join, resolve } from "node:path";
import { check } from "../check.js";
import type { CheckResult } from "../check.js";
import { toHtml } from "../html.js";
import { toJSON, toMermaid } from "../mermaid.js";
import { analyseFiles, findEntries, loadConfig } from "../node.js";
import { checkOutputs, FORMATS, markdownSection, outputFiles, writeOutputs } from "../outputs.js";
import type { FileReport, OutputFormat } from "../outputs.js";
import { parseArgs, UsageError } from "./args.js";
import type { Io } from "./args.js";
import type { StepsIR } from "../ir.js";

export const ANALYSE_HELP = `  workflow-steps <files or dirs...> [options]

  --format <mermaid|json|markdown|html>  Output format. Default mermaid.
  --json                            The step graph as JSON on stdout. With --out or --strict: a JSON report
                                    on stdout instead, and the files keep --format (default mermaid).
  --out <dir>                       Write one file per workflow (html: one index.html) instead of printing.
  --check                           With --out: write nothing, exit 1 when a file there is stale.
  --strict                          Exit 1 when a workflow has unknown steps.
  --max-unknown <n>                 Unknown steps allowed per workflow. Implies --strict. Default 0.
  --max-unlabeled <n>               Activities and children with a derived label allowed. Implies --strict.
  --workflow <name>                 Only this workflow function. Repeatable. A name that matches nothing is exit 2.
  --project <tsconfig.json>         Follow tsconfig "paths" aliases when resolving helpers.
  --config <file>                   Adapter rules for a wrapper SDK (.json, .js, .mjs, .ts).
  --direction <TD|LR>               Mermaid flow direction. Default TD.
  --details                         Mermaid: add each node's detail line.
  --no-sites                        Leave call-site offsets out of the JSON.
`;

const VALUE_FLAGS = new Set(["format", "out", "workflow", "project", "config", "direction", "max-unknown", "max-unlabeled"]);
const BOOLEAN_FLAGS = new Set(["json", "check", "strict", "details", "no-sites", "help"]);

/** `--json` with `--out` or `--strict`: stdout is this, the contract in docs/cli.md. */
interface Report {
  ok: boolean;
  workflows: string[];
  files?: Array<{ path: string; status: FileReport["status"] }>;
  fix?: string;
  strict?: CheckResult;
}

const slash = (p: string) => p.replace(/\\/g, "/");
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const shellQuote = (a: string) => (/^[\w./:=@%+,-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);

/** How many names a one-line list shows before "and N more". */
const MAX_NAMES = 20;
const nameList = (names: string[], max = MAX_NAMES) => names.length <= max ? names.join(", ") : `${names.slice(0, max).join(", ")} and ${names.length - max} more`;
const baseName = (name: string) => name.replace(/~\d+$/, "");

export interface AnalyseOptions {
  /** The stderr lines for a person: what was found, and the note on several flowcharts. Default true. The MCP server has its own summary. */
  notes?: boolean;
}

export async function runAnalyse(argv: string[], io: Io, options: AnalyseOptions = {}): Promise<number> {
  const args = parseArgs(argv, VALUE_FLAGS, BOOLEAN_FLAGS);
  const flag = (n: string) => args.flags.get(n)?.[0];
  const has = (n: string) => args.flags.has(n);
  if (args._.length === 0) throw new UsageError("give at least one file or directory, for example: workflow-steps src/workflows");
  const outDir = flag("out");
  const num = (n: string) => { const v = flag(n); if (v === undefined) return undefined; const x = Number(v); if (!Number.isInteger(x) || x < 0) throw new UsageError(`--${n} needs a whole number`); return x; };
  const maxUnknown = num("max-unknown");
  const maxUnlabeled = num("max-unlabeled");
  const strict = has("strict") || maxUnknown !== undefined || maxUnlabeled !== undefined;
  // --json picks what stdout is. It changes the format only when stdout is the result: with
  // --out or --strict, stdout is the report and the files keep --format, so --check checks the same files.
  const report = has("json") && (outDir !== undefined || strict);
  const format = (flag("format") ?? (has("json") && !report ? "json" : "mermaid")) as OutputFormat;
  if (!FORMATS.includes(format)) throw new UsageError(`unknown --format ${format} (mermaid, json, markdown, html)`);
  const direction = (flag("direction") ?? "TD").toUpperCase();
  if (direction !== "TD" && direction !== "LR") throw new UsageError("--direction is TD or LR");
  if (has("check") && !outDir) throw new UsageError("--check compares the files in a directory, so it needs --out <dir> (to fail on unknown steps, use --strict)");
  if (has("json") && !report && format !== "json") throw new UsageError(`--json prints the step graph as JSON, so it cannot be combined with --format ${format} unless --out or --strict is given`);

  const config = flag("config") ? await loadConfig(flag("config")!, io.cwd) : undefined;
  const requested = args.flags.get("workflow") ?? [];
  const analyse = (workflows: string[]) => analyseFiles({
    paths: args._,
    cwd: io.cwd,
    ...(flag("project") ? { project: flag("project")! } : {}),
    ...(workflows.length ? { workflows } : {}),
    ...(config ? { config } : {}),
    sites: !has("no-sites"),
  });
  const ir = analyse(requested);
  const missing = requested.filter((n) => !ir.workflows.some((w) => w.name === n || baseName(w.name) === n));
  if (missing.length > 0) {
    const names = analyse([]).workflows.map((w) => w.name);
    const asked = missing.map((n) => `"${n}"`).join(", ");
    throw new UsageError(`no workflow named ${asked} in ${args._.join(", ")}; ${names.length === 0 ? "no workflows were found there" : `the workflows found are: ${nameList(names)}`}`);
  }
  for (const d of ir.diagnostics) io.err(`${d.severity}: ${d.message}${d.file ? ` (${d.file}${d.line ? `:${d.line}` : ""})` : ""}\n`);
  const notes = options.notes !== false;
  if (ir.workflows.length === 0) io.err(noWorkflowsHint(args._, io.cwd));
  else if (notes && !has("check") && !strict) io.err(foundLine(ir, findEntries(args._, io.cwd).length));

  const result: Report = { ok: ir.workflows.length > 0 || !(has("check") || strict), workflows: ir.workflows.map((w) => w.name) };
  const mopts = { direction: direction as "TD" | "LR", details: has("details") };
  if (outDir) {
    const files = outputFiles(ir, { format, ...mopts });
    const dir = resolve(io.cwd, outDir);
    const shown = (name: string) => slash(join(outDir, name));
    const prune = !has("workflow"); // with --workflow, other workflows' files are not leftovers
    const done = has("check") ? checkOutputs(dir, files, format, prune) : writeOutputs(dir, files, format, prune);
    result.files = done.map((f) => ({ path: shown(f.name), status: f.status }));
    if (has("check")) {
      const stale = done.filter((f) => f.status !== "unchanged");
      for (const f of stale) io.err(`stale  ${shown(f.name)}: ${f.status === "leftover" ? "no workflow produces it any more" : f.status}\n`);
      if (stale.length > 0) {
        result.ok = false;
        result.fix = `npx workflow-steps ${argv.filter((a) => a !== "--check").map(shellQuote).join(" ")}`;
        io.err(`${count(stale.length, "stale file")} in ${slash(outDir)}. To update, run: ${result.fix}\n`);
      } else io.err(`${count(done.length, "file")} in ${slash(outDir)} ${done.length === 1 ? "is" : "are"} up to date\n`);
    } else {
      for (const f of done) if (f.status !== "unchanged") io.err(`${f.status} ${shown(f.name)}\n`);
      const unchanged = done.filter((f) => f.status === "unchanged").length;
      if (unchanged > 0) io.err(`${count(unchanged, "file")} unchanged in ${slash(outDir)}\n`);
    }
  } else if (!report) {
    if (format === "json") io.out(toJSON(ir));
    else if (format === "markdown") io.out(ir.workflows.map((wf) => markdownSection(wf, mopts)).join("\n"));
    else if (format === "html") io.out(toHtml(ir, mopts));
    else {
      io.out(ir.workflows.map((wf) => `%% workflow: ${wf.name}\n${toMermaid(wf, mopts)}`).join("\n"));
      if (notes && ir.workflows.length > 1) io.err(`note: these are ${ir.workflows.length} flowcharts in a row, not one Mermaid document. For one diagram use --workflow <name>, for one file each --out <dir>, for one document that renders --format markdown.\n`);
    }
  }

  if (strict) {
    const res = check(ir, { ...(maxUnknown !== undefined ? { maxUnknown } : {}), ...(maxUnlabeled !== undefined ? { maxUnlabeled } : {}) });
    for (const w of res.workflows) {
      io.err(`${w.ok ? "ok  " : "FAIL"} ${w.name}: ${count(w.steps, "step")}, ${w.unknown.length} unknown, ${w.unlabeled.length} unlabeled\n`);
      for (const u of w.unknown) io.err(`       unknown    ${u.loc.file}:${u.loc.line}  ${u.label}: ${u.reason}\n`);
      if (!w.ok && maxUnlabeled !== undefined) for (const u of w.unlabeled) io.err(`       unlabeled  ${u.loc.file}:${u.loc.line}  ${u.label}\n`);
    }
    result.strict = res;
    if (!res.ok) result.ok = false;
  }
  if (report) io.out(`${JSON.stringify(result, null, 2)}\n`);
  return result.ok ? 0 : 1;
}

/** One line on stderr: `3 workflows in 12 files: a (8 steps), b (5 steps, 2 unknown)`. */
function foundLine(ir: StepsIR, files: number): string {
  const counts = check(ir).workflows;
  const each = counts.map((w) => `${w.name} (${count(w.steps, "step")}${w.unknown.length > 0 ? `, ${w.unknown.length} unknown` : ""})`);
  return `${count(ir.workflows.length, "workflow")} in ${count(files, "file")}: ${nameList(each, 10)}\n`;
}

/** What to say when nothing was found: what counts, and where to point the tool. */
function noWorkflowsHint(paths: string[], cwd: string): string {
  const files = findEntries(paths, cwd).length;
  const where = paths.join(", ");
  if (files === 0) return `no TypeScript or JavaScript files found in ${where}. Dependencies, build output, tests and hidden directories are skipped.\n`;
  return `no workflows found in ${count(files, "source file")} in ${where}.
A workflow is an exported function that calls Temporal's workflow API: activities from proxyActivities, executeChild, sleep or condition.
In a directory, files that never import @temporalio/workflow (directly or through a relative import) are skipped.
Point the tool at your workflow code, for example: npx workflow-steps src/workflows
`;
}
