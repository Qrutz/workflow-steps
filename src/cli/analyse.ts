/** `workflow-steps <files or dirs...>`: analyse, print or write, and the checks. */

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { check } from "../check.js";
import { toJSON, toMermaid } from "../mermaid.js";
import { analyseFiles, loadConfig } from "../node.js";
import type { StepsIR, Workflow } from "../ir.js";
import { parseArgs, UsageError } from "./args.js";
import type { Io } from "./args.js";

export const ANALYSE_HELP = `  workflow-steps <files or dirs...> [options]

  --format <json|mermaid|markdown>  Output format. Default json.
  --out <dir>                       Write one file per workflow instead of printing.
  --workflow <name>                 Only this workflow function. Repeatable.
  --project <tsconfig.json>         Follow tsconfig "paths" aliases when resolving helpers.
  --config <file>                   Adapter rules for a wrapper SDK (.json, .js, .mjs, .ts).
  --direction <TD|LR>               Mermaid flow direction. Default TD.
  --details                         Mermaid: add each node's detail line.
  --no-sites                        Leave call-site offsets out of the JSON.
  --check                           Exit 1 when a workflow has unknown nodes (CI).
  --max-unknown <n>                 Unknown nodes allowed per workflow with --check. Default 0.
  --max-unlabeled <n>               Activities and children with a derived label allowed. Default: no limit.
`;

const VALUE_FLAGS = new Set(["format", "out", "workflow", "project", "config", "direction", "max-unknown", "max-unlabeled"]);

const fileSafe = (name: string) => name.replace(/[^A-Za-z0-9_.-]+/g, "-");

function markdown(wf: Workflow, opts: { direction?: "TD" | "LR"; details?: boolean }): string {
  return `## ${wf.name}\n\n${wf.title ? `${wf.title}.\n\n` : ""}\`\`\`mermaid\n${toMermaid(wf, opts)}\`\`\`\n`;
}

export async function runAnalyse(argv: string[], io: Io): Promise<number> {
  const args = parseArgs(argv, VALUE_FLAGS);
  const flag = (n: string) => args.flags.get(n)?.[0];
  if (args._.length === 0) throw new UsageError("give at least one file or directory");
  const format = flag("format") ?? "json";
  if (!["json", "mermaid", "markdown"].includes(format)) throw new UsageError(`unknown --format ${format} (json, mermaid, markdown)`);
  const direction = (flag("direction") ?? "TD").toUpperCase();
  if (direction !== "TD" && direction !== "LR") throw new UsageError("--direction is TD or LR");
  const config = flag("config") ? await loadConfig(flag("config")!, io.cwd) : undefined;
  const ir = analyseFiles({
    paths: args._,
    cwd: io.cwd,
    ...(flag("project") ? { project: flag("project")! } : {}),
    ...(args.flags.get("workflow")?.length ? { workflows: args.flags.get("workflow")! } : {}),
    ...(config ? { config } : {}),
    sites: !args.flags.has("no-sites"),
  });
  for (const d of ir.diagnostics) io.err(`${d.severity}: ${d.message}${d.file ? ` (${d.file}${d.line ? `:${d.line}` : ""})` : ""}\n`);
  if (ir.workflows.length === 0) io.err("no workflows found: an exported async function with at least one step is a workflow\n");

  const mopts = { direction: direction as "TD" | "LR", details: args.flags.has("details") };
  const outDir = flag("out");
  if (outDir) {
    mkdirSync(resolve(io.cwd, outDir), { recursive: true });
    for (const wf of ir.workflows) {
      const one: StepsIR = { ...ir, workflows: [wf] };
      const [ext, text] = format === "json" ? ["json", toJSON(one)] : format === "mermaid" ? ["mmd", toMermaid(wf, mopts)] : ["md", markdown(wf, mopts)];
      const file = join(resolve(io.cwd, outDir), `${fileSafe(wf.name)}.${ext}`);
      writeFileSync(file, text);
      io.err(`wrote ${file}\n`);
    }
  } else if (format === "json") io.out(toJSON(ir));
  else if (format === "markdown") io.out(ir.workflows.map((wf) => markdown(wf, mopts)).join("\n"));
  else io.out(ir.workflows.map((wf) => `%% workflow: ${wf.name}\n${toMermaid(wf, mopts)}`).join("\n"));

  if (args.flags.has("check")) {
    const num = (n: string) => { const v = flag(n); if (v === undefined) return undefined; const x = Number(v); if (!Number.isInteger(x) || x < 0) throw new UsageError(`--${n} needs a whole number`); return x; };
    const maxUnknown = num("max-unknown");
    const maxUnlabeled = num("max-unlabeled");
    const res = check(ir, { ...(maxUnknown !== undefined ? { maxUnknown } : {}), ...(maxUnlabeled !== undefined ? { maxUnlabeled } : {}) });
    for (const w of res.workflows) {
      io.err(`${w.ok ? "ok  " : "FAIL"} ${w.name}: ${w.steps} steps, ${w.unknown.length} unknown, ${w.unlabeled.length} unlabeled\n`);
      for (const u of w.unknown) io.err(`       unknown    ${u.loc.file}:${u.loc.line}  ${u.label}: ${u.reason}\n`);
      if (!w.ok && maxUnlabeled !== undefined) for (const u of w.unlabeled) io.err(`       unlabeled  ${u.loc.file}:${u.loc.line}  ${u.label}\n`);
    }
    if (ir.workflows.length === 0 || !res.ok) return 1;
  }
  return 0;
}
