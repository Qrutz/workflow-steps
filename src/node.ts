/**
 * The file system side: a host that reads from disk, entry discovery for a directory,
 * tsconfig `paths`, and config loading. Everything in `index.ts` stays pure.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { analyseProject } from "./analyse.js";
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

const SKIP_DIR = new Set(["node_modules", "dist", "build", "lib", "out", "coverage", ".git"]);

/** Files and directories as a list of source files. A directory is walked; tests and declarations are skipped. */
export function findEntries(paths: string[], cwd = process.cwd()): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) { if (!SKIP_DIR.has(name) && !name.startsWith(".")) walk(p); continue; }
      if (!/\.(ts|tsx|mts|cts)$/.test(name) || /\.d\.[cm]?ts$/.test(name) || /\.(test|spec)\.[cm]?tsx?$/.test(name)) continue;
      out.push(slash(p));
    }
  };
  for (const given of paths) {
    const p = isAbsolute(given) ? given : resolve(cwd, given);
    if (!existsSync(p)) throw new Error(`no such file or directory: ${given}`);
    if (statSync(p).isDirectory()) walk(p); else out.push(slash(p));
  }
  return out;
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
  return analyseProject({
    entries: findEntries(opts.paths, cwd),
    host: fsHost(project),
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

export { analyseRef, GitError } from "./git.js";
export type { AnalyseRefOptions } from "./git.js";
