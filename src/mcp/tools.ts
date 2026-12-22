/**
 * The three MCP tools. Each builds an argv, runs the CLI command in-process with a
 * capturing `Io`, and returns what it printed. No second implementation of anything.
 */

import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { check } from "../check.js";
import type { StepsIR } from "../ir.js";
import { EXIT } from "../cli/args.js";
import type { Io } from "../cli/args.js";
import { runAnalyse } from "../cli/analyse.js";
import { runDiff } from "../cli/diff.js";

type Prop = { type: "string" | "boolean" | "array"; description: string; enum?: string[]; items?: { type: "string" }; minItems?: number };
interface Schema { type: "object"; properties: Record<string, Prop>; required?: string[]; additionalProperties: false }
type Args = Record<string, unknown>;
export interface ToolResult { content: Array<{ type: "text"; text: string }>; isError: boolean }

/** Tool output above this many characters is replaced by a note: it would not fit an agent's context well. */
export const MAX_OUTPUT = 60_000;

const strings = (description: string): Prop => ({ type: "array", items: { type: "string" }, description });
const PATHS: Prop = { ...strings("Files or directories with workflow code, relative to cwd. A directory is walked; tests and .d.ts files are skipped."), minItems: 1 };
const CWD: Prop = { type: "string", description: "Absolute directory that relative paths resolve against. Default: the directory the server was started in." };
const WORKFLOW = strings("Only these workflow functions, by name. Use it to narrow a large result.");
const PROJECT: Prop = { type: "string", description: "A tsconfig.json, to follow its `paths` aliases when resolving helpers." };
const CONFIG: Prop = { type: "string", description: "Adapter rules for a wrapper SDK, as a .json file. Only JSON is accepted here: .js and .ts configs run code when loaded." };

// Every tool reads files and returns text. None writes, deletes or reaches the network.
const annotations = (title: string) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });

interface Tool { name: string; title: string; description: string; inputSchema: Schema; annotations: ReturnType<typeof annotations> }

export const TOOLS: Tool[] = [
  {
    name: "analyse",
    title: "Analyse workflows",
    description: "Analyse (analyze) Temporal TypeScript workflow code and draw each workflow as a diagram of its steps: activities, child workflows, timers, waits, branches, loops and compensations. Use it to understand, explain or review what a workflow does. Returns a summary line per workflow (step and unknown counts), then Mermaid flowcharts, Markdown, or the JSON step graph. The code is parsed, never run.",
    inputSchema: {
      type: "object",
      properties: {
        paths: PATHS,
        cwd: CWD,
        workflow: WORKFLOW,
        format: { type: "string", enum: ["mermaid", "markdown", "json"], description: "mermaid (default): one flowchart per workflow. markdown: a heading and a fenced Mermaid block per workflow. json: the step graph." },
        sites: { type: "boolean", description: "json only: keep call-site offsets. Default false, which keeps the result smaller." },
        project: PROJECT,
        config: CONFIG,
      },
      required: ["paths"],
      additionalProperties: false,
    },
    annotations: annotations("Analyse workflows"),
  },
  {
    name: "check",
    title: "Check committed diagrams",
    description: "Check whether the workflow diagrams committed in a directory still match the code. It writes and deletes nothing. Use it after changing workflow code to see which diagram files are stale. Returns pass or fail, then a JSON report: each file's status (unchanged, missing, changed, leftover), the command that regenerates them, and with strict the steps the analyser could not resolve.",
    inputSchema: {
      type: "object",
      properties: {
        paths: PATHS,
        out: { type: "string", description: "The directory that holds the committed diagrams, relative to cwd." },
        format: { type: "string", enum: ["mermaid", "markdown", "json", "html"], description: "The format of the committed files: .mmd, .md, .json, or one index.html. Default mermaid." },
        strict: { type: "boolean", description: "Also fail when a workflow has steps the analyser could not resolve. Default false." },
        cwd: CWD,
        workflow: WORKFLOW,
        project: PROJECT,
        config: CONFIG,
      },
      required: ["paths", "out"],
      additionalProperties: false,
    },
    annotations: annotations("Check committed diagrams"),
  },
  {
    name: "diff",
    title: "Diff workflow steps",
    description: "Describe what changed in each workflow between two versions: steps added, removed, moved or changed, and which changes can break replay of running executions. Give a git ref as base (head defaults to the working tree), or before and after paths. Returns Markdown by default. It reads git objects and files and writes nothing; nothing is checked out.",
    inputSchema: {
      type: "object",
      properties: {
        base: { type: "string", description: "Git commit, branch or tag of the old version, for example main or HEAD~1. cwd must be inside the repository." },
        head: { type: "string", description: "Git ref of the new version. Default: the working tree, uncommitted edits included." },
        mergeBase: { type: "boolean", description: "With base: compare from the common ancestor of base and head, as a pull request does." },
        paths: strings("With base: files or directories to compare, relative to cwd. Default: the whole repository."),
        before: { type: "string", description: "Instead of git: the old version, a file or directory of source, or a step-graph .json file. Needs after." },
        after: { type: "string", description: "Instead of git: the new version, of the same kind as before." },
        format: { type: "string", enum: ["markdown", "text", "json", "mermaid"], description: "markdown (default): sentences and a picture per workflow. text: sentences. json: the structured diff. mermaid: pictures only." },
        workflow: WORKFLOW,
        project: PROJECT,
        config: CONFIG,
        cwd: CWD,
      },
      additionalProperties: false,
    },
    annotations: annotations("Diff workflow steps"),
  },
];

/** The first argument that does not match the tool's schema, as a sentence. */
function invalid(schema: Schema, args: Args): string | undefined {
  for (const k of Object.keys(args)) if (!(k in schema.properties)) return `unknown argument "${k}"`;
  for (const k of schema.required ?? []) if (args[k] === undefined) return `"${k}" is required`;
  for (const [k, v] of Object.entries(args)) {
    const p = schema.properties[k]!;
    const ok = p.type === "array"
      ? Array.isArray(v) && v.every((x) => typeof x === "string") && v.length >= (p.minItems ?? 0)
      : typeof v === p.type && (!p.enum || p.enum.includes(v as string));
    if (!ok) return `"${k}" must be ${p.type === "array" ? "a list of strings" : p.enum ? `one of ${p.enum.join(", ")}` : `a ${p.type}`}${p.minItems ? ", not empty" : ""}`;
    // Values go into a CLI argv; one that starts with "-" would be read as a flag (--out, --config, a git option).
    const flag = (Array.isArray(v) ? v : [v]).find((x) => typeof x === "string" && x.startsWith("-"));
    if (flag !== undefined) return `"${k}" cannot start with "-" (got ${JSON.stringify(flag)}); write a path like that as ./${flag}`;
  }
  if (args.cwd !== undefined) {
    const cwd = args.cwd as string;
    if (!isAbsolute(cwd)) return `"cwd" must be an absolute path`;
    if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return `"cwd" is not a directory: ${cwd}`;
  }
  if (typeof args.config === "string" && !/\.json$/i.test(args.config)) return `"config" must be a .json file; .js and .ts configs run code, so this server does not load them`;
  return undefined;
}

interface Run { code: number; out: string; err: string }

/** Runs a CLI command with stdout and stderr captured. A throw is exit 2, as in the bin entry. */
async function run(command: (argv: string[], io: Io) => Promise<number>, argv: string[], cwd: string): Promise<Run> {
  let out = "";
  let err = "";
  const io: Io = { out: (t) => { out += t; }, err: (t) => { err += t; }, cwd };
  try {
    return { code: await command(argv, io), out, err };
  } catch (e) {
    return { code: EXIT.usage, out, err: `${err}workflow-steps: ${e instanceof Error ? e.message : String(e)}\n` };
  }
}

const text = (...parts: string[]) => parts.filter((p) => p.trim() !== "").map((p) => ({ type: "text" as const, text: p }));
const stderr = (r: Run) => (r.err ? `stderr:\n${r.err}` : "");
const failed = (r: Run): ToolResult => ({ content: text(r.out, r.err || `exit code ${r.code}`), isError: true });
const capped = (out: string) => out.length <= MAX_OUTPUT ? out
  : `The result is ${out.length} characters, more than the ${MAX_OUTPUT} this server returns at once. Call again with "workflow" set to some of the names above.`;

const flags = (name: string, values: unknown) => ((values as string[] | undefined) ?? []).flatMap((v) => [`--${name}`, v]);
const one = (name: string, value: unknown) => (typeof value === "string" ? [`--${name}`, value] : []);
const sourceArgv = (a: Args) => [...(a.paths as string[]), ...flags("workflow", a.workflow), ...one("project", a.project), ...one("config", a.config)];

// The CLI's stderr lines for a person (what was found, the note on several flowcharts) are left out: the summary below says it.
const analyseQuiet = (argv: string[], io: Io) => runAnalyse(argv, io, { notes: false });

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function summary(ir: StepsIR): string {
  if (ir.workflows.length === 0) return "No workflows found. A workflow is an exported function that calls Temporal's workflow API: an activity, a child workflow, a timer or a wait.";
  const counts = check(ir).workflows;
  const lines = ir.workflows.map((wf, i) => `- ${wf.name}: ${plural(counts[i]!.steps, "step")}, ${counts[i]!.unknown.length} unknown (${wf.loc.file}:${wf.loc.line})`);
  return `${plural(ir.workflows.length, "workflow")}:\n${lines.join("\n")}`;
}

async function analyse(a: Args, cwd: string): Promise<ToolResult> {
  const graph = await run(analyseQuiet, [...sourceArgv(a), "--format", "json", "--no-sites"], cwd);
  if (graph.code === EXIT.usage) return failed(graph);
  const format = (a.format as string | undefined) ?? "mermaid";
  const shown = format === "json" && !a.sites ? graph : await run(analyseQuiet, [...sourceArgv(a), "--format", format], cwd);
  if (shown.code === EXIT.usage) return failed(shown);
  let ir: StepsIR;
  try { ir = JSON.parse(graph.out) as StepsIR; } catch { return failed(graph); }
  return { content: text(summary(ir), capped(shown.out), stderr(shown)), isError: false };
}

/** Exported for the tests: the argv each tool hands to the CLI. `--check` compares and writes nothing; with `--out`, `--json` makes stdout the report and leaves the format alone. */
export const checkArgv = (a: Args) => [...sourceArgv(a), "--out", a.out as string, "--check", ...(a.format !== undefined ? ["--format", a.format as string] : []), ...(a.strict ? ["--strict"] : []), "--json"];

async function checkTool(a: Args, cwd: string): Promise<ToolResult> {
  const r = await run(runAnalyse, checkArgv(a), cwd);
  if (r.code === EXIT.usage) return failed(r);
  const verdict = r.code === EXIT.ok ? `Check passed: the files in ${a.out} match the code.`
    : `Check failed: a file in ${a.out} is missing, changed or left over${a.strict ? ", or a workflow has unknown steps" : ""}, or no workflow was found. The report follows.`;
  return { content: text(verdict, capped(r.out), stderr(r)), isError: false };
}

export function diffArgv(a: Args): string[] | string {
  const format = (a.format as string | undefined) ?? "markdown";
  // The CLI trims Markdown to fit; ask it to fit under this server's cap.
  const opts = ["--format", format, ...(format === "markdown" ? ["--max-length", String(MAX_OUTPUT)] : []),
    ...flags("workflow", a.workflow), ...one("project", a.project), ...one("config", a.config)];
  if (a.before !== undefined || a.after !== undefined) {
    if (a.base !== undefined || a.head !== undefined || a.mergeBase !== undefined || a.paths !== undefined) return "give either before and after, or base, not both";
    if (a.before === undefined || a.after === undefined) return "before and after go together";
    const [before, after] = [a.before as string, a.after as string];
    // Two step graphs are positional arguments; source files or directories go with --before and --after.
    const graphs = /\.json$/i.test(before) && /\.json$/i.test(after);
    return [...(graphs ? [before, after] : ["--before", before, "--after", after]), ...opts];
  }
  if (a.base === undefined) return a.head !== undefined || a.mergeBase !== undefined ? "head and mergeBase need base" : "give base (a git ref), or before and after";
  return ["--base", a.base as string, ...one("head", a.head), ...(a.mergeBase ? ["--merge-base"] : []), ...opts, ...((a.paths as string[] | undefined) ?? [])];
}

async function diff(a: Args, cwd: string): Promise<ToolResult> {
  const argv = diffArgv(a);
  if (typeof argv === "string") return { content: text(argv), isError: true };
  const r = await run(runDiff, argv, cwd);
  if (r.code === EXIT.usage) return failed(r);
  return { content: text(capped(r.out) || "No output.", stderr(r)), isError: false };
}

const HANDLERS: Record<string, (a: Args, cwd: string) => Promise<ToolResult>> = { analyse, check: checkTool, diff };

export const isTool = (name: string) => name in HANDLERS;

/** Runs a tool. Bad arguments come back as a tool error the model can read and fix. */
export async function callTool(name: string, args: Args, io: Io): Promise<ToolResult> {
  const problem = invalid(TOOLS.find((t) => t.name === name)!.inputSchema, args);
  if (problem) return { content: text(`Invalid arguments: ${problem}.`), isError: true };
  return HANDLERS[name]!(args, (args.cwd as string | undefined) ?? io.cwd);
}
