/** `workflow-steps diff`: what changed in each workflow between two versions, in words and as a picture. */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { analyseProject } from "../analyse.js";
import { diffIR, formatDiff, markdownCode } from "../diff.js";
import { toDiffMermaid } from "../diff-mermaid.js";
import { analyseRef, GitError, mergeBase, openRepo, repoPath } from "../git.js";
import type { Repo } from "../git.js";
import type { StepsIR } from "../ir.js";
import { toMermaid } from "../mermaid.js";
import { analyseFiles, findEntries, fsHost, loadConfig } from "../node.js";
import { EXIT, parseArgs, UsageError } from "./args.js";
import type { Io } from "./args.js";

export const DIFF_HELP = `  workflow-steps diff --base <ref> [--head <ref>] [files or dirs...]   two commits
  workflow-steps diff --before <path> --after <path>                  two files or directories of source
  workflow-steps diff <before.json> <after.json>                      two step graphs written with --json

  --base <ref>                      The commit, branch or tag to compare from. Read from git, not checked out.
                                    The repository is the one that holds the working directory, so run
                                    it from inside the repository. Outside one, the first path decides.
  --head <ref>                      The commit to compare to. Default: the working tree.
  --merge-base                      Compare from the common ancestor of base and head, as a pull request does.
  --format <text|markdown|mermaid|json>  Default text. markdown is a pull request comment.
  --json                            Same as --format json.
  --exit-code                       Exit 1 when a workflow changed.
  --workflow <name>                 Only this workflow function. Repeatable.
  --project <tsconfig.json>         Follow tsconfig "paths" aliases. With --base it is read from each commit.
  --config <file>                   Adapter rules. Always read from the working tree, for both sides.
  --direction <TD|LR>               Diagram flow direction. Default TD.
  --details                         Diagrams: add each node's detail line.
  --no-diagram                      markdown: words only.
  --no-replay-note                  Leave out the notes about replay of open executions.
  --max-length <n>                  markdown: longest output in characters. Default 65000.
`;

const VALUE_FLAGS = new Set(["base", "head", "before", "after", "format", "workflow", "project", "config", "direction", "max-length"]);
const FLAGS = new Set([...VALUE_FLAGS, "merge-base", "json", "exit-code", "details", "no-diagram", "no-replay-note"]);

/**
 * A path with symlinks resolved the way git resolves the top of a repository, also when the
 * path itself is gone (a deleted file still has a place), and the nearest directory that exists.
 */
function existing(abs: string): { path: string; dir: string } {
  let at = abs;
  let rest = "";
  while (!existsSync(at) && dirname(at) !== at) { rest = `/${basename(at)}${rest}`; at = dirname(at); }
  const real = realpathSync(at).replace(/\\/g, "/");
  return { path: `${real}${rest}`, dir: rest === "" && statSync(at).isDirectory() ? real : rest === "" ? dirname(real) : real };
}

interface Side { ir: StepsIR; label: { ref?: string; commit?: string; mergeBase?: true; path?: string; worktree?: true } }

export async function runDiff(argv: string[], io: Io): Promise<number> {
  const json = argv.includes("--json") || argv.some((a, i) => a === "--format=json" || (a === "--format" && argv[i + 1] === "json"));
  try {
    return await run(argv, io);
  } catch (err) {
    // Every failure here is bad usage or unreadable input: one sentence, exit 2.
    const message = err instanceof Error ? err.message : String(err);
    if (!json) throw err instanceof UsageError ? err : new UsageError(message);
    io.out(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
    io.err(`workflow-steps: ${message}\n`);
    return EXIT.usage;
  }
}

async function run(argv: string[], io: Io): Promise<number> {
  const args = parseArgs(argv, VALUE_FLAGS);
  for (const name of args.flags.keys()) if (!FLAGS.has(name)) throw new UsageError(`unknown option --${name} for diff`);
  const flag = (n: string) => args.flags.get(n)?.[0];
  const format = args.flags.has("json") ? "json" : flag("format") ?? "text";
  if (!["text", "markdown", "mermaid", "json"].includes(format)) throw new UsageError(`unknown --format ${format} (text, markdown, mermaid, json)`);
  const direction = (flag("direction") ?? "TD").toUpperCase();
  if (direction !== "TD" && direction !== "LR") throw new UsageError("--direction is TD or LR");
  const maxLength = flag("max-length") === undefined ? undefined : Number(flag("max-length"));
  if (maxLength !== undefined && (!Number.isInteger(maxLength) || maxLength < 1)) throw new UsageError("--max-length needs a whole number");
  const config = flag("config") ? await loadConfig(flag("config")!, io.cwd) : undefined;
  const project = flag("project");
  const shared = { ...(config ? { config } : {}), sites: false };

  let before: Side;
  let after: Side;
  if (flag("base") !== undefined) {
    if (flag("before") !== undefined || flag("after") !== undefined) throw new UsageError("use --base and --head, or --before and --after, not both");
    const head = flag("head");
    // Git is read from the working directory. When that is not inside a repository, the
    // repository that holds the first path is used, and the paths are taken as absolute.
    const fetch = io.network === true;
    let gitCwd = io.cwd;
    let paths = args._.length > 0 ? args._ : ["."];
    let gitProject = project;
    let repo: Repo;
    try { repo = openRepo(io.cwd, { fetch }); } catch (err) {
      const first = args._[0] ? existing(resolve(io.cwd, args._[0])).dir : undefined;
      if (!first || first === existing(io.cwd).dir) throw err;
      try { repo = openRepo(first, { fetch }); } catch { throw new GitError(`not a git repository: ${io.cwd}, and ${first} (from the first path) is not inside one either. --base and --head read commits; to compare two directories outside git use --before and --after.`); }
      gitCwd = first;
      paths = paths.map((p) => existing(resolve(io.cwd, p)).path);
      if (project) gitProject = existing(resolve(io.cwd, project)).path;
    }
    const at = { cwd: gitCwd, paths, fetch, ...(gitProject ? { project: gitProject } : {}), ...shared };
    const baseRef = args.flags.has("merge-base") ? mergeBase(repo, flag("base")!, head ?? "HEAD") : flag("base")!;
    const a = analyseRef({ ...at, ref: baseRef });
    before = { ir: a.ir, label: { ref: flag("base")!, commit: a.commit, ...(args.flags.has("merge-base") ? { mergeBase: true as const } : {}) } };
    let missing: string[];
    if (head !== undefined) {
      const b = analyseRef({ ...at, ref: head });
      after = { ir: b.ir, label: { ref: head, commit: b.commit } };
      missing = b.missing;
    } else {
      // The working tree, addressed from the top of the repository so both sides name files the same way.
      const found = paths.map((given) => { const rel = repoPath(repo, given); return rel === undefined ? undefined : `${repo.root}/${rel}`.replace(/\/$/, ""); });
      missing = paths.filter((_, i) => !found[i] || !existsSync(found[i]!));
      const tsconfig = project ? resolve(io.cwd, project) : undefined;
      after = {
        ir: analyseProject({ entries: findEntries(found.filter((p): p is string => !!p && existsSync(p))), host: fsHost(tsconfig && existsSync(tsconfig) ? tsconfig : undefined), root: repo.root, ...shared }),
        label: { worktree: true },
      };
    }
    // A path may be new, or deleted: missing on one side is fine. Missing on both is a typo.
    for (const p of missing) if (a.missing.includes(p)) throw new UsageError(`no such file or directory in ${flag("base")} or in ${head ?? "the working tree"}: ${p}`);
  } else if (flag("before") !== undefined || flag("after") !== undefined) {
    if (flag("before") === undefined || flag("after") === undefined) throw new UsageError("--before and --after go together");
    if (flag("head") !== undefined || args.flags.has("merge-base")) throw new UsageError("--head and --merge-base need --base");
    if (args._.length > 0) throw new UsageError(`unexpected argument ${args._[0]}: --before and --after name the two paths`);
    const side = (path: string): Side => {
      const abs = resolve(io.cwd, path);
      if (!existsSync(abs)) throw new UsageError(`no such file or directory: ${path}`);
      // Paths in the result are relative to each side's own directory, so the two sides name files the same way.
      return { ir: analyseFiles({ paths: [abs], root: statSync(abs).isDirectory() ? abs : dirname(abs), ...(project ? { project: resolve(io.cwd, project) } : {}), ...shared }), label: { path } };
    };
    before = side(flag("before")!);
    after = side(flag("after")!);
  } else {
    if (flag("head") !== undefined || args.flags.has("merge-base")) throw new UsageError("--head and --merge-base need --base");
    const [a, b, ...rest] = args._;
    if (!a || !b || rest.length > 0) throw new UsageError("diff needs --base <ref>, or --before <path> --after <path>, or two step graph files: workflow-steps diff before.json after.json");
    const read = (path: string): Side => {
      let text: string;
      try { text = readFileSync(resolve(io.cwd, path), "utf8"); } catch { throw new UsageError(`no such file: ${path}`); }
      let ir: StepsIR;
      try { ir = JSON.parse(text) as StepsIR; } catch { throw new UsageError(`not JSON: ${path}`); }
      if (!ir || !Array.isArray(ir.workflows)) throw new UsageError(`not a step graph (no "workflows"): ${path}. Write one with: workflow-steps <files> --json`);
      return { ir, label: { path } };
    };
    before = read(a);
    after = read(b);
  }

  const only = args.flags.get("workflow");
  for (const [side, s] of [["before", before], ["after", after]] as const) {
    for (const d of s.ir.diagnostics ?? []) io.err(`${d.severity} (${side}): ${d.message}${d.file ? ` (${d.file}${d.line ? `:${d.line}` : ""})` : ""}\n`);
    if (only?.length) s.ir = { ...s.ir, workflows: s.ir.workflows.filter((w) => only.includes(w.name)) };
  }
  if (before.ir.workflows.length === 0 && after.ir.workflows.length === 0) io.err("no workflows found on either side\n");

  const d = diffIR(before.ir, after.ir);
  const mopts = { direction: direction as "TD" | "LR", details: args.flags.has("details") };
  const diagrams: Record<string, string> = {};
  if ((format === "markdown" && !args.flags.has("no-diagram")) || format === "mermaid") {
    for (const w of d.workflows) {
      // By file as well as name: two workflows with one name are told apart by where they are.
      const bare = (name: string) => name.replace(/~\d+$/, "");
      const a = before.ir.workflows.find((x) => x.loc.file === w.file.before && bare(x.name) === bare(w.name));
      const b = after.ir.workflows.find((x) => x.loc.file === w.file.after && x.name === w.name);
      if (w.status === "changed" && a && b) diagrams[w.name] = toDiffMermaid(a, b, mopts);
      else if (w.status === "added" && b) diagrams[w.name] = toMermaid(b, mopts);
    }
  }

  if (format === "json") io.out(`${JSON.stringify({ ok: true, before: before.label, after: after.label, ...d }, null, 2)}\n`);
  else if (format === "mermaid") {
    io.out(Object.entries(diagrams).map(([name, m]) => `%% workflow: ${name}\n${m}`).join("\n"));
    if (d.same) io.err("no step changes\n");
  } else {
    // A ref that is itself the commit hash is printed once.
    const isHash = (s: Side) => /^[0-9a-f]{7,40}$/i.test(s.label.ref ?? "") && (s.label.commit ?? "").startsWith((s.label.ref ?? "").toLowerCase());
    const short = (s: Side) => (s.label.worktree ? "the working tree" : `${s.label.mergeBase ? "the merge base with " : ""}${isHash(s) ? "" : `${markdownCode(s.label.ref ?? "")} (`}${markdownCode((s.label.commit ?? "").slice(0, 7))}${isHash(s) ? "" : ")"}`);
    io.out(formatDiff(d, {
      format: format as "text" | "markdown", replayNote: !args.flags.has("no-replay-note"), diagrams,
      ...(before.label.commit ? { compared: `${short(before)} with ${short(after)}` } : {}),
      ...(maxLength !== undefined ? { maxLength } : {}),
    }));
  }
  return args.flags.has("exit-code") && !d.same ? EXIT.failed : EXIT.ok;
}
