/**
 * The file system side: a host that reads from disk, entry discovery for a directory,
 * tsconfig `paths`, and config loading. Everything in `index.ts` stays pure.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { analyseProject, HOST_MODULES, NEUTRAL_MODULES } from "./analyse.js";
import type { Host } from "./analyse.js";
import type { StepsConfig } from "./config.js";
import type { StepsIR } from "./ir.js";

const slash = (p: string) => p.replace(/\\/g, "/");

/** Reads files from disk. With a tsconfig, non-relative imports that resolve inside the project are followed too. */
export function fsHost(tsconfigPath?: string): Host {
  const cache = new Map<string, string | undefined>();
  const readFile = (p: string): string | undefined => {
    if (cache.has(p)) return cache.get(p);
    let text: string | undefined;
    try { text = statSync(p).isFile() ? readFileSync(p, "utf8") : undefined; } catch { text = undefined; }
    cache.set(p, text);
    return text;
  };
  if (!tsconfigPath) return { readFile };
  const read = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(read.config ?? {}, ts.sys, dirname(tsconfigPath));
  const resolveModule = (specifier: string, fromFile: string): string | undefined => {
    const r = ts.resolveModuleName(specifier, fromFile, parsed.options, ts.sys).resolvedModule;
    if (!r || r.isExternalLibraryImport || /\.d\.[cm]?ts$/.test(r.resolvedFileName) || r.resolvedFileName.includes("/node_modules/")) return undefined;
    return slash(r.resolvedFileName);
  };
  return { readFile, resolveModule };
}

/** Not walked into: dependencies, build output, tests. Hidden directories are skipped too. */
const SKIP_DIR = new Set(["node_modules", "dist", "build", "out", "coverage", "test", "tests", "__tests__", "__mocks__"]);
const SOURCE = /\.(ts|tsx|mts|cts|js|mjs|cjs|jsx)$/;
const SKIP_FILE = /\.d\.[cm]?ts$|\.(test|spec)\.[cm]?[jt]sx?$|\.min\.[cm]?js$|\.config\.[cm]?[jt]s$/;
/** A JavaScript file is read when it is source: not when a TypeScript file of the same name sits beside it, and not when it is too big to be hand-written. */
const JS = /\.(js|mjs|cjs|jsx)$/;
const MAX_JS_BYTES = 400_000;

const isFile = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };

/**
 * Files and directories as a list of source files. A directory is walked; declarations,
 * tests, dependencies, build output and hidden directories are skipped, and symlinked
 * directories are not followed. A file given by name is always kept.
 */
export function findEntries(paths: string[], cwd = process.cwd()): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let list: Dirent[];
    try { list = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const p = join(dir, d.name);
      if (d.isDirectory()) { if (!SKIP_DIR.has(d.name) && !d.name.startsWith(".")) walk(p); continue; }
      if (!SOURCE.test(d.name) || SKIP_FILE.test(d.name)) continue;
      if (JS.test(d.name)) {
        const stem = d.name.replace(JS, "");
        if (list.some((o) => o.name !== d.name && /\.[cm]?tsx?$/.test(o.name) && o.name.replace(/\.[cm]?tsx?$/, "") === stem)) continue;
        try { if (statSync(p).size > MAX_JS_BYTES) continue; } catch { continue; }
      }
      if (d.isFile() || (d.isSymbolicLink() && isFile(p))) out.push(slash(p));
    }
  };
  for (const given of paths) {
    const p = isAbsolute(given) ? given : resolve(cwd, given);
    if (!existsSync(p)) throw new Error(`no such file or directory: ${given}`);
    if (statSync(p).isDirectory()) walk(p); else out.push(slash(p));
  }
  return out;
}

const IMPORT = /\b(?:from|import|require)\s*\(?\s*["']([^"'\n]+)["']/g;

/**
 * The modules a step can come from: `@temporalio/workflow`, plus the modules a config names.
 * Undefined when a config rule can match a call from any module; then every file has to be
 * analysed.
 */
export function temporalModules(config?: StepsConfig): string[] | undefined {
  const modules = ["@temporalio/workflow", ...(config?.temporalModules ?? [])];
  for (const rule of config?.rules ?? []) {
    if (typeof rule.match === "function" || !rule.match.import) return undefined;
    modules.push(...[rule.match.import].flat());
  }
  return modules;
}

/**
 * The files that can hold a workflow step: those that import one of `modules` (or a subpath
 * of one), directly or through relative imports (and tsconfig aliases, when the host resolves them). This is a
 * text scan, so a big directory costs one read per file instead of a parse.
 */
export function filesImporting(files: string[], modules: string[], host: Host): string[] {
  const deps = new Map<string, string[]>();
  const hits = new Set<string>();
  const resolveRelative = (spec: string, from: string): string | undefined => {
    const base = slash(join(dirname(from), spec));
    const bare = base.replace(/\.(js|mjs|cjs|jsx)$/, "");
    return [base, `${bare}.ts`, `${bare}.tsx`, `${bare}.mts`, `${bare}.cts`, `${base}/index.ts`, `${base}/index.tsx`, `${bare}.js`, `${base}.js`, `${base}/index.js`]
      .find((p) => SOURCE.test(p) && host.readFile(p) !== undefined);
  };
  const queue = [...files];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (deps.has(file)) continue;
    const list: string[] = [];
    deps.set(file, list);
    for (const m of (host.readFile(file) ?? "").matchAll(IMPORT)) {
      const spec = m[1]!;
      // The same test the analyser applies: a workflow module, or a Temporal package that is not on the client, worker or activity side.
      if (modules.some((mod) => spec === mod || spec.startsWith(`${mod}/`)) || (/^@temporalio\//.test(spec) && !HOST_MODULES.test(spec) && !NEUTRAL_MODULES.test(spec))) { hits.add(file); continue; }
      const target = spec.startsWith(".") ? resolveRelative(spec, file) : host.resolveModule?.(spec, file);
      if (target) { list.push(target); queue.push(target); }
    }
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const [file, list] of deps) if (!hits.has(file) && list.some((d) => hits.has(d))) { hits.add(file); grew = true; }
  }
  // A file named as a workflows file is kept even when all its work goes through a package the scan cannot read.
  return files.filter((f) => hits.has(f) || /workflows?\.[cm]?[jt]s$/i.test(f.slice(f.lastIndexOf("/") + 1)));
}

export interface AnalyseFilesOptions {
  /** Files or directories. */
  paths: string[];
  /** A tsconfig.json, for `paths` aliases. Optional. */
  project?: string;
  workflows?: string[];
  config?: StepsConfig;
  /** Output paths are relative to this. Default: the working directory. */
  root?: string;
  cwd?: string;
  sites?: boolean;
}

export function analyseFiles(opts: AnalyseFilesOptions): StepsIR {
  const cwd = opts.cwd ?? process.cwd();
  const project = opts.project ? resolve(cwd, opts.project) : undefined;
  if (project && !existsSync(project)) throw new Error(`no such tsconfig: ${opts.project}`);
  const host = fsHost(project);
  const modules = temporalModules(opts.config);
  // A file given by name is analysed. A directory is narrowed to the files that reach Temporal.
  const entries = opts.paths.flatMap((p) => {
    const found = findEntries([p], cwd);
    return modules && statSync(resolve(cwd, p)).isDirectory() ? filesImporting(found, modules, host) : found;
  });
  return analyseProject({
    entries,
    host,
    root: slash(resolve(cwd, opts.root ?? ".")),
    ...(opts.workflows ? { workflows: opts.workflows } : {}),
    ...(opts.config ? { config: opts.config } : {}),
    ...(opts.sites !== undefined ? { sites: opts.sites } : {}),
  });
}

/**
 * A config file: `.json` is read; `.js` / `.mjs` / `.cjs` / `.ts` is imported and its
 * default export (or `config` export) used. A `.ts` config needs a runtime that can
 * import TypeScript (Node 22.18+, tsx, bun, deno).
 */
export async function loadConfig(file: string, cwd = process.cwd()): Promise<StepsConfig> {
  const p = isAbsolute(file) ? file : resolve(cwd, file);
  if (!existsSync(p)) throw new Error(`no such config file: ${file}`);
  if (p.endsWith(".json")) return JSON.parse(readFileSync(p, "utf8")) as StepsConfig;
  let mod: Record<string, unknown>;
  try { mod = (await import(pathToFileURL(p).href)) as Record<string, unknown>; } catch (err) {
    const hint = /\.[cm]?ts$/.test(p) ? " (a .ts config needs a runtime that imports TypeScript: Node 22.18+, tsx, bun or deno)" : "";
    throw new Error(`could not load ${file}${hint}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let config = (mod.default ?? mod.config) as unknown;
  if (config && typeof config === "object" && "default" in (config as object) && !("rules" in (config as object))) config = (config as { default: unknown }).default;
  if (typeof config === "function") config = (config as () => unknown)();
  if (!config || typeof config !== "object") throw new Error(`${file} has no default export that is a config object`);
  return config as StepsConfig;
}

export { checkOutputs, FORMATS, isGenerated, markdownSection, outputFiles, writeOutputs } from "./outputs.js";
export type { FileReport, FileStatus, OutputFile, OutputFormat, OutputOptions } from "./outputs.js";
export { toHtml } from "./html.js";
export { analyseRef, GitError } from "./git.js";
export type { AnalyseRefOptions } from "./git.js";
