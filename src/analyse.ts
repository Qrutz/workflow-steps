/**
 * Temporal TypeScript workflow source, read as STEPS rather than statements.
 *
 * A node is one of a small set of things that matter to a person reading a workflow (an
 * activity, a child workflow, a timer, a wait, a message sent, a version gate), and
 * control flow is drawn only where it changes WHICH of those run. Everything else
 * (variable math, string building, logging, guards that only throw) is not drawn.
 *
 * The rules, in one place:
 *   - `if`/`switch`/ternary: a decision only when an arm holds a step, or (in the workflow
 *     function itself, not in a helper) ends the run early. An arm that only throws is
 *     error handling and invisible. Consecutive `if (x === "a")` / `if (x === "b")` on one
 *     discriminant read as one switch. Arms with identical bodies merge.
 *   - A decision on the result of the step just before it folds INTO that step:
 *     `condition(pred, timeout)` followed by `if (!ok)` is one wait with received / timed
 *     out arms; `if (patched("v2"))` is one version gate with patched / original arms.
 *   - Loops whose body holds a step are one region, never unrolled. `Promise.all([..])` is
 *     a parallel region, `Promise.race([..])` a race, `Promise.all(xs.map(..))` a parallel
 *     loop.
 *   - `try/catch` is invisible unless the catch holds steps. Then the guarded steps are a
 *     `try` region and the catch a `compensation` region (on-cancel when it tests for
 *     cancellation, on-error otherwise); around a single step it is that step's "on error"
 *     arm.
 *   - Helper functions are inlined where called when they contain steps, across files
 *     (relative imports and re-exports, depth-limited, recursion-guarded). A helper with
 *     several steps is a `group` region named by the comment at the call or the function.
 *   - Signal and update handlers are listed beside the flow; a handler whose body holds
 *     steps gets its own `handler` region.
 *     A helper's parameters stand for the call's arguments, so a callback, an activity proxy
 *     or an object of functions handed in is followed where the helper calls it. A `return`
 *     inside an inlined function leaves that function: the flow goes on after the call.
 *   - Anything that looks like a step but cannot be resolved statically (`acts[name]()`,
 *     an import that does not resolve) is an `unknown` node with a reason. Never a guess.
 *     So is an awaited call that cannot be followed (a function passed in, a package
 *     import, a class member): it may run steps and nothing proves it does not.
 *   - Which exported functions are workflows: see docs/detection.md.
 *   - Labels: the call's `summary` option, else a ONE-line comment directly above the
 *     statement or trailing on its line (`// @step Label` works at any length), else
 *     derived from the identifier.
 *
 * Pure: source text in, a plain object out. Uses the TypeScript parser only (no type
 * checker, no program). File access goes through the `Host` the caller passes.
 */

import ts from "typescript";
import { toMermaid } from "./mermaid.js";
import { IR_VERSION } from "./ir.js";
import type { Diagnostic, Edge, Handler, LabelSource, Loc, NodeKind, Region, RegionKind, Site, StepNode, StepsIR, Unknown, Workflow } from "./ir.js";
import { matchPath } from "./config.js";
import type { ArmsSpec, CallInfo, ChainSegment, LabelSpec, RuleHelpers, StepOverride, StepRule, StepsConfig } from "./config.js";
import { cap, clip, durationText, kebab, parseDuration, plural, slug, verbNoun, words } from "./text.js";

export const GENERATOR = { name: "workflow-steps", version: "0.1.0" };

// ─── Input ───────────────────────────────────────────────────────────────────────

/** How the analyser reads files. Paths use forward slashes. */
export interface Host {
  readFile(path: string): string | undefined;
  /** Resolve a non-relative specifier (tsconfig `paths`) to a file inside the project. Optional. */
  resolveModule?(specifier: string, fromFile: string): string | undefined;
}

export interface AnalyseOptions {
  /** Files to look for workflows in. */
  entries: string[];
  host: Host;
  /** Paths in the output are relative to this. Default: the common directory of the entries. */
  root?: string;
  /** Only these workflow functions, in this order. Default: every exported async function that holds a step. */
  workflows?: string[];
  config?: StepsConfig;
  /** Include call-site offsets on nodes. Default true. */
  sites?: boolean;
}

// ─── The walk's own form, before ids ─────────────────────────────────────────────

interface Fold { truthy: [string, string]; falsy: [string, string]; via?: string }

interface Draft {
  kind: NodeKind;
  subtype?: string;
  label: string;
  labelSource: LabelSource;
  detail: string;
  loc: Loc;
  /** The id key: `activity:charge` (named) or `decision` (positional). */
  key: string;
  /** What is called, for merging arms that call the same thing. */
  callee?: string;
  name?: string;
  summary?: string;
  durationMs?: number;
  timeout?: true;
  branches?: Array<{ id: string; label: string }>;
  waitsFor?: string[];
  unknown?: Unknown;
  sites?: Site[];
  fold?: Fold;
  noun?: string;
  explicit?: boolean;
  noComment?: boolean;
  /** A placeholder that turned out not to be needed: not emitted. */
  dead?: boolean;
}

interface RDraft { kind: RegionKind; subtype?: string; label: string; detail: string; loc: Loc; of?: string; /** A comment must not replace the label. */ fixedLabel?: boolean }

type Item =
  | { t: "node"; node: Draft; terminal?: boolean }
  | { t: "branch"; node: Draft; arms: Arm[]; /** A real `switch`: a `break` in an arm leaves it. */ sw?: true }
  /** One inlined function body: a `return` inside it leaves it, not the run. No region of its own. */
  | { t: "frame"; body: Seq }
  | { t: "group"; c: RDraft; body: Seq; infinite?: boolean; /** Started without `await`: runs beside what follows, which does not wait for it. */ aside?: true; /** A loop whose body always leaves: what follows it is reached only when it runs no round. */ bypass?: true; /** A callback given as an object member: it runs when its holder calls it, which need not be here. */ handed?: true }
  | { t: "fork"; c: RDraft; arms: Seq[] }
  | { t: "try"; c: RDraft; body: Seq; lane: { c: RDraft; body: Seq } }
  /** A try with a finally: every way out of `body` (falling off, return, break, continue) passes through `lane`, the finally frame. */
  | { t: "fin"; c: RDraft; body: Seq; lane: { c: RDraft; body: Seq } };

interface Seq { items: Item[]; ends: boolean; endsBy?: "return" | "throw" | "break" | "continue"; /** Ends by leaving an inlined function (`fn`) or a switch, not the run or a loop. */ soft?: "fn" | "switch" }
interface Arm { id: string; label: string; seq: Seq; key: string }

type FnLike = ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration;
/** A closure put in a list to be run later (`undo.push(() => refund())`). */
interface Deferred { fn: FnLike; scope: Scope; prop: string | null; used?: boolean; /** The unknown node that stands for it until the place it runs is found. */ note?: Draft | null }
type MessageKind = "signal" | "query" | "update";
interface Message { kind: MessageKind; name: string | null }

interface FileInfo {
  path: string;
  rel: string;
  sf: ts.SourceFile;
  scope: Scope;
  /** Exported name → where it lives. */
  exports: Map<string, { local: string } | { from: string; name: string }>;
  stars: string[];
  /** Imports a value from a Temporal workflow module. */
  temporal: boolean;
  /** Imports a value from the client, worker, activity or testing packages and none from a workflow module. */
  host: boolean;
  /** Imports both a workflow module and the worker, activity or testing package. */
  mixed?: boolean;
  /** Imports the client or testing package, as a value or as a type. */
  client?: boolean;
}

/** The call a function body is walked for: its arguments, where they were written, and what they started. */
interface CallSite { args: readonly ts.Expression[]; scope: Scope; pend?: Map<number, { list: Item[]; items: Item[] }>; inline?: Set<ts.Node>; /** The first parameter is an element of this list of closures. */ first?: Deferred[] }
interface FnRef { fn: FnLike; scope: Scope; name: string; /** A callback handed to a helper: the helpers being inlined where it was written, not where it is called. */ outer?: Set<ts.Node>; /** The class a method belongs to, for `this`. */ cls?: ts.ClassLikeDeclaration }

type Binding =
  | { k: "fn"; ref: FnRef }
  | { k: "const"; expr: ts.Expression; scope: Scope }
  | { k: "local"; param?: true }
  | { k: "deferred"; list: Deferred[] }
  | { k: "class"; decl: ts.ClassLikeDeclaration; scope: Scope }
  | { k: "ext"; module: string; name: string }
  | { k: "rel"; spec: string; name: string; from: FileInfo }
  | { k: "unresolved"; spec: string; name: string };

interface Scope {
  parent?: Scope;
  file: FileInfo;
  b: Map<string, Binding>;
  /** Variable → the step whose result it holds. */
  bound: Map<string, Draft>;
  /** Variables that hold the negation of that result (`const late = !(await condition(..))`). */
  negated?: Set<string>;
  /** Variable → steps started without `await` and not yet joined, and the list they sit in. */
  pending?: Map<string, { list: Item[]; items: Item[] }>;
  /** The class whose method this scope is the body of. */
  cls?: { decl: ts.ClassLikeDeclaration; scope: Scope };
}

type Root =
  | { t: "ext"; module: string | null }
  | { t: "fn"; ref: FnRef }
  | { t: "activity"; name: string; local: boolean; options?: ts.Expression; scope: Scope }
  | { t: "proxy"; local: boolean; options?: ts.Expression; scope: Scope }
  | { t: "ns"; file: FileInfo }
  | { t: "unresolved"; spec: string; name: string }
  | { t: "message"; m: Message }
  | { t: "trigger" }
  | { t: "deferred"; list: Deferred[] }
  | { t: "class"; decl: ts.ClassLikeDeclaration; scope: Scope }
  | { t: "instance"; decl: ts.ClassLikeDeclaration; scope: Scope }
  | { t: "local"; param?: boolean };

interface Chain { root: Root; segs: ChainSegment[] }

interface HandlerDraft { kind: MessageKind; name?: string; unknown?: Unknown; loc: Loc; body?: Seq; node: ts.Node }

interface Ctx {
  scope: Scope;
  /** Functions being inlined, for the recursion guard. */
  inline: Set<ts.Node>;
  inHelper: boolean;
  via: Site["via"];
  depth: number;
  /** Walking a catch block: a nonCancellable scope there is the compensation itself. */
  inCatch?: boolean;
  /** Inside a `try` that has a `catch`: a throw here is caught, it does not fail the run. */
  inTry?: boolean;
  /** Walking a `switch` case: a `break` leaves the switch. */
  inSwitch?: boolean;
  /** A helper inlined with its parameters bound to this call's arguments: what its calls are depends on the call. */
  nocache?: boolean;
  /** Inside a callback whose returned promises are joined (`Promise.all(xs.map(cb))`): a returned call is as good as awaited. */
  promised?: boolean;
  /** The statement list being built, so a later join can lift steps started earlier out of it. */
  prior?: Item[];
  wf: WfState;
}

interface WfState {
  handlers: HandlerDraft[];
  handlerNodes: Set<ts.Node>;
  handlerWrites: Map<string, Message[]>;
  /** The workflow's file ties it to Temporal: a call that cannot be followed is drawn as unknown. */
  honest: boolean;
  /** The workflow function itself calls a function it was handed: it is a wrapper, drawn whole only where it is called. */
  higherOrder?: boolean;
  /** Helper calls followed so far (see MAX_INLINES). */
  inlines?: number;
}

// ─── Paths (forward slashes, no node:path so the core runs anywhere) ─────────────

function normPath(p: string): string {
  const abs = p.startsWith("/") || /^[A-Za-z]:\//.test(p);
  const out: string[] = [];
  for (const part of p.replace(/\\/g, "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && out.length > 0 && out[out.length - 1] !== "..") out.pop();
    else out.push(part);
  }
  return (abs && !/^[A-Za-z]:$/.test(out[0] ?? "") ? "/" : "") + out.join("/");
}
function dirOf(p: string): string {
  const i = p.lastIndexOf("/");
  return i <= 0 ? (i === 0 ? "/" : "") : p.slice(0, i);
}
function relTo(root: string, p: string): string {
  if (!root) return p;
  const r = root.endsWith("/") ? root : `${root}/`;
  return p.startsWith(r) ? p.slice(r.length) : p;
}
function commonDir(paths: string[]): string {
  if (paths.length === 0) return "";
  let dir = dirOf(paths[0]!);
  for (const p of paths.slice(1)) {
    while (dir && !(p.startsWith(`${dir}/`) || dir === "/")) dir = dirOf(dir);
  }
  return dir;
}

// ─── The analyser ────────────────────────────────────────────────────────────────

const TEMPORAL = "@temporalio/workflow";
/** Temporal packages that run outside the workflow sandbox. A file that imports one of them and no workflow module is not workflow code. */
export const HOST_MODULES = /^@temporalio\/(?:(?:client|worker|activity|testing|nexus)(?:\/|$)|[^/]+\/(?:client|worker|activity|activities|testing)(?:\/|$))/;
/** Temporal packages that say nothing about which side a file is on. */
export const NEUTRAL_MODULES = /^@temporalio\/(common|proto|envconfig|plugin|interceptors-opentelemetry)(\/|$)/;
/** Methods of built-in values: a call of one on a value passed in is not a hidden step. */
const BUILTIN_METHODS = new Set(["then", "catch", "finally", "push", "pop", "shift", "unshift", "map", "filter", "forEach", "find", "findIndex", "includes", "get", "set", "has", "add", "delete", "clear", "join", "slice", "splice", "sort", "keys", "values", "entries", "toString", "test", "match", "replace", "split", "trim", "next", "at", "concat", "reduce", "some", "every", "flat", "flatMap", "indexOf", "startsWith", "endsWith", "toISOString", "getTime", "toFixed", "padStart", "call", "apply", "bind"]);
/** Temporal calls that are never steps and are not looked into. */
const TEMPORAL_QUIET = new Set([
  "defineSignal", "defineQuery", "defineUpdate", "workflowInfo", "allHandlersFinished", "isCancellation",
  "proxyActivities", "proxyLocalActivities", "proxySinks", "uuid4", "upsertSearchAttributes", "upsertMemo",
  "setCurrentDetails", "getCurrentDetails", "inWorkflowContext", "currentUpdateInfo", "setWorkflowOptions",
  "defineWorkflowOptions", "makeContinueAsNewFunc",
]);

export function analyseProject(opts: AnalyseOptions): StepsIR {
  const config = opts.config ?? {};
  const temporalModules = new Set([TEMPORAL, ...(config.temporalModules ?? [])]);
  const rules = config.rules ?? [];
  const passthrough = new Set(["String", "Number", "Boolean", ...(config.passthrough ?? [])]);
  const maxDepth = config.maxDepth ?? 16;
  // One workflow follows at most this many helper calls. Past it a helper is marked, not drawn:
  // a guard against helpers that fan out, not a limit real code is expected to reach.
  const MAX_INLINES = 4000;
  const withSites = opts.sites !== false;
  const entries = opts.entries.map(normPath);
  const root = opts.root ? normPath(opts.root) : commonDir(entries);
  const diagnostics: Diagnostic[] = [];
  const files = new Map<string, FileInfo | null>();
  /** Functions some workflow inlined: exported helpers, not workflows of their own. */
  const inlined = new Set<ts.Node>();

  const lineOf = (n: ts.Node, pos: number) => n.getSourceFile().getLineAndCharacterOfPosition(pos).line + 1;
  /** A path as the output shows it: relative to the root, else to the entries' own directory. Never absolute. */
  const entriesDir = commonDir(entries);
  function relOf(p: string): string {
    for (const base of [root, entriesDir]) if (base && p.startsWith(base.endsWith("/") ? base : `${base}/`)) return relTo(base, p);
    const a = (entriesDir || root).split("/").filter(Boolean);
    const b = p.split("/").filter(Boolean);
    let i = 0;
    while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
    return [...a.slice(i).map(() => ".."), ...b.slice(i)].join("/");
  }
  const fileOf = (n: ts.Node): string => relOf(normPath(n.getSourceFile().fileName));
  const locOf = (n: ts.Node): Loc => ({ file: fileOf(n), line: lineOf(n, n.getStart()), endLine: lineOf(n, n.getEnd()) });
  const text = (n: ts.Node) => n.getText();

  // ── Files, imports, exports ──
  function loadFile(path: string): FileInfo | null {
    const known = files.get(path);
    if (known !== undefined) return known;
    const source = opts.host.readFile(path);
    if (source === undefined) { files.set(path, null); return null; }
    const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, path.endsWith(".tsx") || path.endsWith(".jsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const info: FileInfo = { path, rel: relOf(path), sf, scope: undefined as unknown as Scope, exports: new Map(), stars: [], temporal: false, host: false };
    info.scope = { file: info, b: new Map(), bound: new Map() };
    files.set(path, info);
    const isExport = (st: ts.Statement) => ts.canHaveModifiers(st) && (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const isDefault = (st: ts.Statement) => ts.canHaveModifiers(st) && (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
    let hard = false;
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
        // Even a type-only import of the client says this file talks to one.
        if (/^@temporalio\/(client|testing)(\/|$)/.test(st.moduleSpecifier.text)) info.client = true;
        if (st.importClause?.isTypeOnly) continue;
        const spec = st.moduleSpecifier.text;
        if (temporalModules.has(spec) || (/^@temporalio\//.test(spec) && !HOST_MODULES.test(spec) && !NEUTRAL_MODULES.test(spec))) info.temporal = true;
        else if (HOST_MODULES.test(spec)) { info.host = true; if (!/client/.test(spec)) hard = true; }
        const bind = (local: string, name: string) => {
          // `#x` is a package.json "imports" alias: always a file of this project.
          const relative = spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("#") || (opts.host.resolveModule?.(spec, path) !== undefined);
          info.scope.b.set(local, relative ? { k: "rel", spec, name, from: info } : { k: "ext", module: spec, name });
        };
        const c = st.importClause;
        if (!c) continue;
        if (c.name) bind(c.name.text, "default");
        if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) bind(c.namedBindings.name.text, "*");
        if (c.namedBindings && ts.isNamedImports(c.namedBindings)) {
          for (const el of c.namedBindings.elements) if (!el.isTypeOnly) bind(el.name.text, (el.propertyName ?? el.name).text);
        }
      }
      if (ts.isExportDeclaration(st)) {
        const spec = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : null;
        if (!st.exportClause && spec) info.stars.push(spec);
        if (st.exportClause && ts.isNamedExports(st.exportClause)) {
          for (const el of st.exportClause.elements) {
            const name = (el.propertyName ?? el.name).text;
            info.exports.set(el.name.text, spec ? { from: spec, name } : { local: name });
          }
        }
      }
      if (ts.isFunctionDeclaration(st) && st.name && isExport(st)) info.exports.set(isDefault(st) ? "default" : st.name.text, { local: st.name.text });
      if (ts.isClassDeclaration(st) && st.name && isExport(st)) info.exports.set(isDefault(st) ? "default" : st.name.text, { local: st.name.text });
      // `export default async function () {}` / `export default async () => {}`: registered as "default".
      const anon = ts.isFunctionDeclaration(st) && !st.name && st.body && isDefault(st) ? st : ts.isExportAssignment(st) && !st.isExportEquals && (ts.isArrowFunction(unwrapExpr(st.expression)) || ts.isFunctionExpression(unwrapExpr(st.expression))) ? unwrapExpr(st.expression) as FnLike : null;
      if (anon) { info.scope.b.set("\u0000default", { k: "fn", ref: { fn: anon, scope: info.scope, name: "default" } }); info.exports.set("default", { local: "\u0000default" }); }
      if (ts.isVariableStatement(st) && isExport(st)) {
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name)) info.exports.set(d.name.text, { local: d.name.text });
          else if (ts.isObjectBindingPattern(d.name)) for (const el of d.name.elements) if (ts.isIdentifier(el.name)) info.exports.set(el.name.text, { local: el.name.text });
        }
      }
      if (ts.isExportAssignment(st) && !st.isExportEquals && ts.isIdentifier(st.expression)) info.exports.set("default", { local: st.expression.text });
    }
    collectDecls(sf.statements, info.scope);
    // Activity, worker and test code does not run in the workflow sandbox. A file that also imports a workflow module may still hold a workflow.
    // One file can hold a workflow and its worker: then only steps that resolve count, and nothing is guessed.
    if (info.temporal) { info.host = false; info.mixed = hard; }
    return info;
  }

  /** `#lib/x` through the "imports" map of the nearest package.json, as an absolute path. */
  const pkgImports = new Map<string, Record<string, unknown> | null>();
  function packageImport(spec: string, from: string): string | null {
    for (let dir = dirOf(from); ; dir = dirOf(dir)) {
      let map = pkgImports.get(dir);
      if (map === undefined) {
        const raw = opts.host.readFile(`${dir}/package.json`);
        try { const j = raw ? JSON.parse(raw) as { imports?: Record<string, unknown> } : null; map = j && j.imports && typeof j.imports === "object" ? j.imports : null; } catch { map = null; }
        pkgImports.set(dir, map);
      }
      if (map) {
        const pick = (v: unknown): string | null => typeof v === "string" ? v : v && typeof v === "object" ? Object.values(v as Record<string, unknown>).map(pick).find((x) => x !== null) ?? null : null;
        for (const [key, value] of Object.entries(map)) {
          const target = pick(value);
          if (!target) continue;
          if (key === spec) return normPath(`${dir}/${target}`);
          const star = key.indexOf("*");
          if (star >= 0 && spec.startsWith(key.slice(0, star)) && spec.endsWith(key.slice(star + 1)) && spec.length >= key.length - 1) {
            return normPath(`${dir}/${target.replace("*", spec.slice(star, spec.length - (key.length - star - 1)))}`);
          }
        }
        return null;
      }
      if (dir === "" || dir === "/") return null;
    }
  }
  function resolveSpec(spec: string, from: string): FileInfo | null {
    const tryPaths: string[] = [];
    if (spec.startsWith("#")) { const viaPkg = packageImport(spec, from); if (viaPkg) { spec = viaPkg; from = "/"; } }
    if (spec.startsWith(".") || spec.startsWith("/")) {
      const base = normPath(spec.startsWith("/") ? spec : `${dirOf(from)}/${spec}`);
      const bare = base.replace(/\.(js|mjs|cjs|jsx)$/, "");
      tryPaths.push(base, `${bare}.ts`, `${bare}.tsx`, `${bare}.mts`, `${bare}.cts`, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`, `${bare}.js`, `${base}.js`, `${base}/index.js`);
    } else {
      const r = opts.host.resolveModule?.(spec, from);
      if (r) tryPaths.push(normPath(r));
    }
    for (const p of tryPaths) {
      if (!/\.(ts|tsx|mts|cts|js|mjs|cjs|jsx)$/.test(p)) continue;
      const f = loadFile(p);
      if (f) return f;
    }
    return null;
  }

  const isProjectSpec = (spec: string) => spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("#");
  function exportOf(file: FileInfo, name: string, depth = 0): Binding | undefined {
    if (depth > 12) return undefined;
    const e = file.exports.get(name);
    if (e && "local" in e) return follow(file.scope.b.get(e.local), depth + 1);
    if (e) {
      const target = resolveSpec(e.from, file.path);
      if (target) return exportOf(target, e.name, depth + 1);
      // A re-export from a package is that package's function, not an unreadable project file.
      return isProjectSpec(e.from) ? { k: "unresolved", spec: e.from, name: e.name } : { k: "ext", module: e.from, name: e.name };
    }
    let pkg: string | undefined;
    for (const spec of file.stars) {
      const target = resolveSpec(spec, file.path);
      const b = target ? exportOf(target, name, depth + 1) : undefined;
      if (b) return b;
      if (!target && !isProjectSpec(spec)) pkg = spec;
    }
    // `export * from "a-package"`: a name found nowhere else comes from there.
    return pkg ? { k: "ext", module: pkg, name } : undefined;
  }

  /** A binding, through relative imports, to where the thing is declared. */
  function follow(b: Binding | undefined, depth = 0): Binding | undefined {
    if (!b || b.k !== "rel" || depth > 12) return b;
    if (b.name === "*") return b;
    const target = resolveSpec(b.spec, b.from.path);
    if (!target) return { k: "unresolved", spec: b.spec, name: b.name };
    return exportOf(target, b.name, depth + 1) ?? { k: "unresolved", spec: b.spec, name: b.name };
  }

  function lookup(name: string, s: Scope | undefined): Binding | undefined {
    for (let c = s; c; c = c.parent) { const b = c.b.get(name); if (b) return follow(b); }
    return undefined;
  }
  function lookupFn(name: string, s: Scope | undefined): FnRef | undefined {
    const b = lookup(name, s);
    if (b?.k === "fn") return b.ref;
    if (b?.k === "const") { const c = chainOf(b.expr, b.scope); if (c && c.root.t === "fn" && c.segs.length === 0) return c.root.ref; }
    return undefined;
  }
  function lookupConst(name: string, s: Scope | undefined): ts.Expression | undefined {
    const b = lookup(name, s);
    return b?.k === "const" && !(b.expr as { __synthetic?: boolean }).__synthetic ? b.expr : undefined;
  }
  function lookupBound(name: string, s: Scope | undefined): Draft | undefined {
    for (let c = s; c; c = c.parent) { const v = c.bound.get(name); if (v) return v; }
    return undefined;
  }
  function lookupNegated(name: string, s: Scope | undefined): boolean {
    for (let c = s; c; c = c.parent) if (c.bound.has(name)) return !!c.negated?.has(name);
    return false;
  }
  const newScope = (parent: Scope): Scope => ({ parent, file: parent.file, b: new Map(), bound: new Map() });

  // ── Declarations ──
  function collectDecls(stmts: readonly ts.Statement[], scope: Scope) {
    for (const st of stmts) {
      if (ts.isFunctionDeclaration(st) && st.name && st.body) scope.b.set(st.name.text, { k: "fn", ref: { fn: st, scope, name: st.name.text } });
      if (ts.isClassDeclaration(st) && st.name) scope.b.set(st.name.text, { k: "class", decl: st, scope });
      if (!ts.isVariableStatement(st)) continue;
      const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) {
          // A `let` that is assigned again holds a run-time value: its initialiser says nothing.
          // `let agent: Agent | null = null; .. agent = new Agent()`: declared empty and given its value once. It stands for that value.
          const empty = !d.initializer || d.initializer.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(d.initializer) && d.initializer.text === "undefined");
          const once = !isConst && empty ? soleAssignment(d.name.text, st) : null;
          if (!once && (!d.initializer || (!isConst && reassigned(d.name.text, st)))) { scope.b.set(d.name.text, { k: "local" }); continue; }
          const init = unwrapExpr(once ?? d.initializer!);
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) scope.b.set(d.name.text, { k: "fn", ref: { fn: init, scope, name: d.name.text } });
          else scope.b.set(d.name.text, { k: "const", expr: init, scope });
        } else if (ts.isObjectBindingPattern(d.name)) {
          const init = d.initializer ? unwrapExpr(d.initializer) : undefined;
          for (const el of d.name.elements) {
            if (!ts.isIdentifier(el.name)) continue;
            const prop = el.propertyName && (ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName)) ? el.propertyName.text : el.name.text;
            // `{ [name]: act }`: the member is a run-time value, never the local's name.
            const computed = el.propertyName && ts.isComputedPropertyName(el.propertyName) ? el.propertyName.expression : null;
            // Decided lazily: the initialiser may be a proxy declared further down.
            scope.b.set(el.name.text, init && !el.dotDotDotToken ? { k: "const", expr: computed ? elementOf(init, computed) : memberOf(init, prop), scope } : { k: "local" });
          }
        } else if (ts.isArrayBindingPattern(d.name)) {
          // `const [a, b] = await Promise.all([x(), y()])` or `= [x(), y()]`: each name stands for the element at its place.
          let src = d.initializer ? unwrapExpr(d.initializer) : undefined;
          if (src && ts.isCallExpression(src) && /^Promise\.(all|allSettled)$/.test(src.expression.getText()) && src.arguments[0]) src = unwrapExpr(src.arguments[0]);
          const els = src && ts.isArrayLiteralExpression(src) && !src.elements.some((x) => ts.isSpreadElement(x)) ? src.elements : null;
          d.name.elements.forEach((el, k) => {
            if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name)) return;
            const from = els && !el.dotDotDotToken ? els[k] : undefined;
            scope.b.set(el.name.text, from && !ts.isOmittedExpression(from) ? { k: "const", expr: unwrapExpr(from), scope } : { k: "local" });
          });
        }
      }
    }
  }
  /** The right side of the only assignment to this name in the function (or file) that declares it, when it is a plain `=`. */
  function soleAssignment(name: string, decl: ts.Node): ts.Expression | null {
    let c: ts.Node = decl.parent;
    while (c.parent && !ts.isFunctionLike(c) && !ts.isSourceFile(c)) c = c.parent;
    const found: ts.Expression[] = [];
    let other = false;
    const visit = (x: ts.Node) => {
      if (ts.isBinaryExpression(x) && x.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && x.operatorToken.kind <= ts.SyntaxKind.LastAssignment && ts.isIdentifier(x.left) && x.left.text === name) {
        if (x.operatorToken.kind === ts.SyntaxKind.EqualsToken) found.push(x.right); else other = true;
      }
      ts.forEachChild(x, visit);
    };
    visit(c);
    const r = found.length === 1 && !other ? unwrapExpr(found[0]!) : null;
    // A value that is awaited or built at run time by a function literal says nothing more than `local`.
    return r && (ts.isNewExpression(r) || ts.isCallExpression(r) || ts.isObjectLiteralExpression(r) || ts.isIdentifier(r) || ts.isPropertyAccessExpression(r)) ? r : null;
  }
  /** Is this `let`/`var` assigned anywhere in the function (or file) that declares it? */
  const assignedIn = new WeakMap<ts.Node, Set<string>>();
  function reassigned(name: string, decl: ts.Node): boolean {
    let c: ts.Node = decl.parent;
    while (c.parent && !ts.isFunctionLike(c) && !ts.isSourceFile(c)) c = c.parent;
    let set = assignedIn.get(c);
    if (!set) {
      set = new Set();
      const out = set;
      const visit = (x: ts.Node) => {
        if (ts.isBinaryExpression(x) && x.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && x.operatorToken.kind <= ts.SyntaxKind.LastAssignment && ts.isIdentifier(x.left)) out.add(x.left.text);
        if ((ts.isPostfixUnaryExpression(x) || ts.isPrefixUnaryExpression(x)) && (x.operator === ts.SyntaxKind.PlusPlusToken || x.operator === ts.SyntaxKind.MinusMinusToken) && ts.isIdentifier(x.operand)) out.add(x.operand.text);
        ts.forEachChild(x, visit);
      };
      visit(c);
      assignedIn.set(c, set);
    }
    return set.has(name);
  }
  function elementOf(obj: ts.Expression, key: ts.Expression): ts.Expression {
    return Object.assign(ts.factory.createElementAccessExpression(obj, key), { __synthetic: true });
  }
  /** `const { charge } = acts` reads as `const charge = acts.charge`. */
  const memberCache = new Map<string, ts.Expression>();
  function memberOf(obj: ts.Expression, prop: string): ts.Expression {
    const key = `${obj.getSourceFile().fileName}:${obj.pos}:${prop}`;
    let e = memberCache.get(key);
    if (!e) { e = Object.assign(ts.factory.createPropertyAccessExpression(obj, prop), { __synthetic: true }); memberCache.set(key, e); }
    return e;
  }

  // ── Callee chains: what a call is, through imports, aliases and proxies ──
  function isTemporalModule(m: string | null): boolean { return m === null || temporalModules.has(m); }

  /** The one function literal handed to a plain call of a package function (`traced(fn, opts)`, `memo(fn)`), if that is what `e` is. */
  function wrappedFn(e: ts.Expression, scope: Scope, depth: number): ts.ArrowFunction | ts.FunctionExpression | null {
    if (!ts.isCallExpression(e) || !ts.isIdentifier(e.expression)) return null;
    const fns = e.arguments.map((x) => unwrapExpr(x)).filter((x): x is ts.ArrowFunction | ts.FunctionExpression => ts.isArrowFunction(x) || ts.isFunctionExpression(x));
    if (fns.length !== 1 || fns[0] !== unwrapExpr(e.arguments[0]!)) return null;
    const c = chainOf(e.expression, scope, depth + 1);
    return c && c.root.t === "ext" && c.root.module !== null && !isTemporalModule(c.root.module) && !/^@temporalio\//.test(c.root.module) && c.segs.length <= 1 ? fns[0]! : null;
  }
  function chainOf(e: ts.Expression, scope: Scope, depth = 0): Chain | null {
    if (depth > 12) return null;
    e = unwrapExpr(e);
    if (ts.isIdentifier(e)) {
      const b = lookup(e.text, scope);
      if (!b) return { root: { t: "ext", module: null }, segs: [{ name: e.text }] };
      switch (b.k) {
        case "ext": return { root: { t: "ext", module: b.module }, segs: b.name === "*" || b.name === "default" ? [] : [{ name: b.name }] };
        case "rel": return { root: { t: "ns", file: b.from }, segs: [{ name: `\u0000${b.spec}` }] };
        case "fn": return { root: { t: "fn", ref: b.ref }, segs: [] };
        case "unresolved": return { root: { t: "unresolved", spec: b.spec, name: b.name }, segs: [] };
        case "local": return { root: { t: "local", param: !!b.param }, segs: [] };
        case "deferred": return { root: { t: "deferred", list: b.list }, segs: [] };
        case "class": return { root: { t: "class", decl: b.decl, scope: b.scope }, segs: [] };
        case "const": {
          // `const classify = traced(async (x) => ..)`: a package function wrapped around a function written here. Calling the name runs that function.
          const w = wrappedFn(b.expr, b.scope, depth);
          if (w) return { root: { t: "fn", ref: { fn: w, scope: b.scope, name: e.text } }, segs: [] };
          return classifyValue(chainOf(b.expr, b.scope, depth + 1), b.scope) ?? { root: { t: "local" }, segs: [] };
        }
      }
    }
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return { root: { t: "fn", ref: { fn: e, scope, name: "" } }, segs: [] };
    if (e.kind === ts.SyntaxKind.ThisKeyword) {
      for (let c: Scope | undefined = scope; c; c = c.parent) if (c.cls) return { root: { t: "instance", decl: c.cls.decl, scope: c.cls.scope }, segs: [] };
      return null;
    }
    // `(urgent ? quick : slow).explain()`: one proxy or the other, the member is the same either way.
    if (ts.isConditionalExpression(e)) {
      const a = chainOf(e.whenTrue, scope, depth + 1);
      const b = chainOf(e.whenFalse, scope, depth + 1);
      if (!a || !b || a.root.t !== b.root.t) return null;
      if (a.root.t === "proxy" && a.segs.length === 0 && b.segs.length === 0) return a;
      if (a.root.t === "activity" && b.root.t === "activity" && a.root.name === b.root.name) return a;
      if (a.root.t === "ext" && b.root.t === "ext" && isTemporalModule(a.root.module) && a.root.module === b.root.module && a.root.module !== null && a.segs.length === 1 && b.segs.length === 1 && !a.segs[0]!.args && !b.segs[0]!.args) return a;
      return null;
    }
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
      // A member of an object literal the parser can see (`steps.discover`, `opts.check`).
      const key = ts.isPropertyAccessExpression(e) ? e.name.text : ts.isStringLiteralLike(e.argumentExpression) ? e.argumentExpression.text : null;
      const o = key !== null ? objectOf(e.expression, scope, depth + 1) : null;
      if (o) { const m = memberChain(o, key!, depth + 1); if (m) return m; }
      // An element of a list of closures put aside for later (`tasks[i]`).
      if (ts.isElementAccessExpression(e) && key === null && ts.isIdentifier(unwrapExpr(e.expression))) {
        const list = deferredOf(lookup((unwrapExpr(e.expression) as ts.Identifier).text, scope));
        if (list.length > 0) return { root: { t: "deferred", list }, segs: [] };
      }
      const r = chainOf(e.expression, scope, depth + 1);
      if (!r) return null;
      if ((r.root.t === "instance" || r.root.t === "class") && r.segs.length === 0 && key !== null) {
        const m = classMember(r.root.decl, key, r.root.t === "class");
        if (!m) return { root: r.root, segs: [{ name: key }] };
        if (ts.isMethodDeclaration(m) && m.body) return { root: { t: "fn", ref: { fn: m, scope: r.root.scope, name: key, cls: r.root.decl } }, segs: [] };
        if (ts.isPropertyDeclaration(m) && m.initializer) {
          const init = unwrapExpr(m.initializer);
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return { root: { t: "fn", ref: { fn: init, scope: r.root.scope, name: key, cls: r.root.decl } }, segs: [] };
          const s2 = newScope(r.root.scope); s2.cls = { decl: r.root.decl, scope: r.root.scope };
          return classifyValue(chainOf(m.initializer, s2, depth + 1), s2);
        }
        return { root: r.root, segs: [{ name: key }] };
      }
      const seg: ChainSegment = ts.isPropertyAccessExpression(e) ? { name: e.name.text }
        : ts.isStringLiteralLike(e.argumentExpression) ? { name: e.argumentExpression.text } : { name: "[]", dynamic: true };
      // A namespace import of a project file: the member is that file's export.
      if (r.root.t === "ns" && r.segs.length === 1 && r.segs[0]!.name.startsWith("\u0000")) {
        const spec = r.segs[0]!.name.slice(1);
        const target = resolveSpec(spec, r.root.file.path);
        const b = target && !seg.dynamic ? exportOf(target, seg.name) : undefined;
        if (!b) return { root: { t: "unresolved", spec, name: seg.name }, segs: [] };
        return bindingChain(b, depth + 1);
      }
      if (r.root.t === "proxy" && r.segs.length === 0 && !seg.dynamic) return { root: { t: "activity", name: seg.name, local: r.root.local, options: r.root.options, scope: r.root.scope }, segs: [] };
      return { root: r.root, segs: [...r.segs, seg] };
    }
    if (ts.isCallExpression(e) || ts.isNewExpression(e)) {
      const r = chainOf(e.expression, scope, depth + 1);
      if (!r) return null;
      if (r.root.t === "class" && r.segs.length === 0 && ts.isNewExpression(e)) return { root: { t: "instance", decl: r.root.decl, scope: r.root.scope }, segs: [] };
      // What a visible function returns, when that is something to call (`grading(minutes).grade()`, a helper that hands back a helper).
      if (r.root.t === "fn" && r.segs.length === 0 && ts.isCallExpression(e)) {
        const ret = returnOf(r.root.ref, e.arguments, scope);
        const c = ret ? chainOf(ret.expr, ret.scope, depth + 1) : null;
        if (c && c.root.t !== "local" && !(c.root.t === "ext" && c.root.module === null)) return c;
      }
      return classifyValue(called(r, e.arguments ?? []), scope);
    }
    return null;
  }

  /** The expression a function returns when it has one obvious result: an expression body, or a last `return`. */
  function returnOf(ref: FnRef, args?: readonly ts.Expression[], argScope?: Scope): { expr: ts.Expression; scope: Scope } | null {
    const fn = ref.fn;
    if (!fn.body) return null;
    const scope = newScope(ref.scope);
    if (ref.cls) scope.cls = { decl: ref.cls, scope: ref.scope };
    bindParams(fn, scope, args && argScope ? { args, scope: argScope } : undefined);
    if (!ts.isBlock(fn.body)) return { expr: fn.body, scope };
    collectDecls(fn.body.statements, scope);
    const last = fn.body.statements[fn.body.statements.length - 1];
    return last && ts.isReturnStatement(last) && last.expression ? { expr: last.expression, scope } : null;
  }

  /** An object literal an expression stands for, through constants, members and what visible functions return. */
  function objectOf(e: ts.Expression, scope: Scope, depth = 0): { obj: ts.ObjectLiteralExpression; scope: Scope } | null {
    if (depth > 12) return null;
    e = unwrapExpr(e);
    if (ts.isObjectLiteralExpression(e)) return { obj: e, scope };
    if (ts.isIdentifier(e)) { const b = lookup(e.text, scope); return b?.k === "const" && (!(b.expr as { __synthetic?: boolean }).__synthetic || ts.isPropertyAccessExpression(b.expr)) ? objectOf(b.expr, b.scope, depth + 1) : null; }
    if (ts.isPropertyAccessExpression(e)) {
      const o = objectOf(e.expression, scope, depth + 1);
      const p = o ? memberExpr(o.obj, e.name.text) : null;
      return o && p && !ts.isMethodDeclaration(p) ? objectOf(p, o.scope, depth + 1) : null;
    }
    if (ts.isCallExpression(e)) {
      const c = chainOf(e.expression, scope, depth + 1);
      if (!c || c.root.t !== "fn" || c.segs.length !== 0) return null;
      const ret = returnOf(c.root.ref, e.arguments, scope);
      return ret ? objectOf(ret.expr, ret.scope, depth + 1) : null;
    }
    return null;
  }
  function memberExpr(obj: ts.ObjectLiteralExpression, key: string): ts.Expression | ts.MethodDeclaration | null {
    for (const p of obj.properties) {
      if (!p.name || !(ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) || p.name.text !== key) continue;
      if (ts.isPropertyAssignment(p)) return p.initializer;
      if (ts.isShorthandPropertyAssignment(p)) return p.name;
      if (ts.isMethodDeclaration(p)) return p;
    }
    return null;
  }
  function memberChain(o: { obj: ts.ObjectLiteralExpression; scope: Scope }, key: string, depth: number): Chain | null {
    const m = memberExpr(o.obj, key);
    if (!m) {
      // `{ ...acts }`: a member that is not written out comes from what is spread in, the last spread first.
      for (const p of [...o.obj.properties].reverse()) {
        if (!ts.isSpreadAssignment(p)) continue;
        const c = classifyValue(chainOf(memberOf(p.expression, key), o.scope, depth + 1), o.scope);
        if (c && c.root.t !== "local") return c;
      }
      return null;
    }
    if (ts.isMethodDeclaration(m)) return m.body ? { root: { t: "fn", ref: { fn: m, scope: o.scope, name: key } }, segs: [] } : null;
    const u = unwrapExpr(m);
    if (ts.isArrowFunction(u) || ts.isFunctionExpression(u)) return { root: { t: "fn", ref: { fn: u, scope: o.scope, name: key } }, segs: [] };
    return classifyValue(chainOf(m, o.scope, depth + 1), o.scope);
  }
  function classMember(decl: ts.ClassLikeDeclaration, key: string, isStatic: boolean): ts.ClassElement | null {
    for (const m of decl.members) {
      if (!m.name || !ts.isIdentifier(m.name) || m.name.text !== key) continue;
      const st = ts.canHaveModifiers(m) && (ts.getModifiers(m) ?? []).some((x) => x.kind === ts.SyntaxKind.StaticKeyword);
      if (st === isStatic && (ts.isMethodDeclaration(m) || ts.isPropertyDeclaration(m))) return m;
    }
    return null;
  }

  // ── Closures put aside in a list and run later (saga compensations, thunk pools) ──
  const deferred = new Map<Binding, Deferred[]>();
  function deferredOf(b: Binding | undefined): Deferred[] {
    if (!b) return [];
    const known = deferred.get(b);
    if (known) return known;
    // `const tasks = xs.map((x) => () => step(x))`: a list of thunks, one shape.
    if (b.k === "const") {
      const e = unwrapExpr(b.expr);
      if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "map" && e.arguments[0]) {
        const outer = unwrapExpr(e.arguments[0]);
        if ((ts.isArrowFunction(outer) || ts.isFunctionExpression(outer)) && !ts.isBlock(outer.body)) {
          const inner = unwrapExpr(outer.body as ts.Expression);
          if (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) {
            const s = newScope(b.scope);
            for (const p of outer.parameters) bindLocal(p.name, s);
            const list: Deferred[] = [{ fn: inner, scope: s, prop: null }];
            deferred.set(b, list);
            return list;
          }
        }
      }
    }
    return [];
  }
  /** The closures an iterated expression holds: the list itself, reversed, copied. */
  function listOf(e: ts.Expression, scope: Scope): Deferred[] {
    let u = unwrapExpr(e);
    for (let i = 0; i < 4; i++) {
      if (ts.isCallExpression(u) && ts.isPropertyAccessExpression(u.expression) && ["reverse", "slice", "toReversed", "concat"].includes(u.expression.name.text)) u = unwrapExpr(u.expression.expression);
      else if (ts.isArrayLiteralExpression(u) && u.elements.length === 1 && ts.isSpreadElement(u.elements[0]!)) u = unwrapExpr(u.elements[0].expression);
      else break;
    }
    return ts.isIdentifier(u) ? deferredOf(lookup(u.text, scope)) : [];
  }
  /** `undo.push(() => refund())`, `undo.unshift({ fn: () => refund() })`: remembered against the list. */
  function recordDeferred(call: ts.CallExpression, ctx: Ctx): boolean {
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee) || !["push", "unshift"].includes(callee.name.text) || !ts.isIdentifier(unwrapExpr(callee.expression))) return false;
    const b = lookup((unwrapExpr(callee.expression) as ts.Identifier).text, ctx.scope);
    if (!b) return false;
    const found: Deferred[] = [];
    for (const a of call.arguments) {
      const u = unwrapExpr(a);
      if (ts.isArrowFunction(u) || ts.isFunctionExpression(u)) found.push({ fn: u, scope: ctx.scope, prop: null });
      else if (ts.isObjectLiteralExpression(u)) {
        for (const p of u.properties) {
          if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) { const i = unwrapExpr(p.initializer); if (ts.isArrowFunction(i) || ts.isFunctionExpression(i)) found.push({ fn: i, scope: ctx.scope, prop: p.name.text }); }
          if (ts.isMethodDeclaration(p) && ts.isIdentifier(p.name) && p.body) found.push({ fn: p, scope: ctx.scope, prop: p.name.text });
        }
      }
    }
    if (found.length === 0) return false;
    const list = deferred.get(b) ?? [];
    for (const f of found) if (!list.some((x) => x.fn === f.fn)) list.push(f);
    deferred.set(b, list);
    return true;
  }

  /** Parameters as locals, then each one as the argument it was called with, when that is something the walk can follow. */
  function bindParams(fn: FnLike, scope: Scope, call?: CallSite): boolean {
    let bound = false;
    fn.parameters.forEach((p, i) => {
      bindLocal(p.name, scope, true);
      const started = call?.pend?.get(i);
      if (started && ts.isIdentifier(p.name)) (scope.pending ??= new Map()).set(p.name.text, started);
      if (i === 0 && call?.first && ts.isIdentifier(p.name)) { scope.b.set(p.name.text, { k: "deferred", list: call.first }); bound = true; return; }
      const a = call?.args[i];
      if (!a || p.dotDotDotToken || ts.isSpreadElement(a)) return;
      if (ts.isIdentifier(p.name)) { const b = argBinding(a, call!.scope, p.name.text, call!.inline); if (b) { scope.b.set(p.name.text, b); bound = true; } return; }
      if (!ts.isObjectBindingPattern(p.name)) return;
      const o = objectOf(a, call!.scope);
      for (const el of p.name.elements) {
        if (!ts.isIdentifier(el.name) || el.dotDotDotToken) continue;
        const key = el.propertyName && (ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName)) ? el.propertyName.text : el.name.text;
        const m = o ? memberExpr(o.obj, key) : null;
        const b = m && ts.isMethodDeclaration(m) ? (m.body ? { k: "fn" as const, ref: { fn: m, scope: o!.scope, name: key } } : undefined)
          : m ? argBinding(m, o!.scope, key, call!.inline) : o ? undefined : argBinding(memberOf(a, key), call!.scope, key);
        if (b) { scope.b.set(el.name.text, b); bound = true; }
      }
    });
    return bound;
  }
  function argBinding(a: ts.Expression, s: Scope, name: string, outer?: Set<ts.Node>): Binding | undefined {
    if (ts.isAwaitExpression(skipParens(a))) return undefined;
    const u = unwrapExpr(a);
    if (ts.isArrowFunction(u) || ts.isFunctionExpression(u)) return { k: "fn", ref: { fn: u, scope: s, name, ...(outer ? { outer } : {}) } };
    if (ts.isStringLiteralLike(u) || ts.isNumericLiteral(u) || ts.isObjectLiteralExpression(u)) return { k: "const", expr: u, scope: s };
    // A name is the caller's own binding: the same list, the same function, the same proxy.
    if (ts.isIdentifier(u)) { const b = lookup(u.text, s); return b && !(b.k === "local" && !b.param && deferredOf(b).length === 0) ? b : undefined; }
    const c = chainOf(u, s);
    if (c && c.root.t !== "local" && !(c.root.t === "ext" && c.root.module === null)) return { k: "const", expr: u, scope: s };
    return objectOf(u, s) ? { k: "const", expr: u, scope: s } : undefined;
  }
  function bindingChain(b: Binding, depth: number): Chain | null {
    switch (b.k) {
      case "fn": return { root: { t: "fn", ref: b.ref }, segs: [] };
      case "const": return classifyValue(chainOf(b.expr, b.scope, depth + 1), b.scope) ?? { root: { t: "local" }, segs: [] };
      case "ext": return { root: { t: "ext", module: b.module }, segs: b.name === "*" || b.name === "default" ? [] : [{ name: b.name }] };
      case "unresolved": return { root: { t: "unresolved", spec: b.spec, name: b.name }, segs: [] };
      default: return { root: { t: "local" }, segs: [] };
    }
  }
  function called(r: Chain, args: readonly ts.Expression[]): Chain {
    const last = r.segs[r.segs.length - 1];
    if (last && !last.args) return { root: r.root, segs: [...r.segs.slice(0, -1), { ...last, args }] };
    return { root: r.root, segs: [...r.segs, { name: "()", args }] };
  }
  /** What a value IS when its initialiser is one of Temporal's constructors. */
  function classifyValue(c: Chain | null, scope: Scope): Chain | null {
    if (!c || c.root.t !== "ext" || !isTemporalModule(c.root.module) || c.segs.length !== 1) return c;
    const s = c.segs[0]!;
    if (!s.args) return c;
    if (s.name === "proxyActivities" || s.name === "proxyLocalActivities") return { root: { t: "proxy", local: s.name === "proxyLocalActivities", options: s.args[0], scope }, segs: [] };
    if (s.name === "defineSignal" || s.name === "defineQuery" || s.name === "defineUpdate") {
      const a0 = s.args[0];
      const kind = ({ defineSignal: "signal", defineQuery: "query", defineUpdate: "update" } as const)[s.name];
      return { root: { t: "message", m: { kind, name: a0 ? staticString(a0, scope) : null } }, segs: [] };
    }
    if (s.name === "Trigger") return { root: { t: "trigger" }, segs: [] };
    return c;
  }
  const pathOf = (c: Chain) => c.segs.map((s) => s.name);
  /** Is this chain Temporal's `name` (`sleep`, `CancellationScope.run`)? */
  function isT(c: Chain | null, ...names: string[]): boolean {
    return !!c && c.root.t === "ext" && isTemporalModule(c.root.module) && names.includes(pathOf(c).join("."));
  }
  function staticString(e: ts.Expression, scope: Scope, depth = 0): string | null {
    e = unwrapExpr(e);
    if (ts.isStringLiteralLike(e)) return e.text;
    if (ts.isIdentifier(e) && depth < 6) { const c = lookupConst(e.text, scope); return c ? staticString(c, scope, depth + 1) : null; }
    if (ts.isTemplateExpression(e)) {
      let s = e.head.text;
      for (const span of e.templateSpans) { const v = staticString(span.expression, scope, depth + 1); if (v === null) return null; s += v + span.literal.text; }
      return s;
    }
    return null;
  }

  // ── Names and values, for labels ──
  const ARITH: Partial<Record<ts.SyntaxKind, string>> = {
    [ts.SyntaxKind.PlusToken]: "plus", [ts.SyntaxKind.MinusToken]: "minus", [ts.SyntaxKind.AsteriskToken]: "times",
    [ts.SyntaxKind.SlashToken]: "over", [ts.SyntaxKind.PercentToken]: "modulo",
  };
  /** The noun an expression is about: `text(order["ship-via"])` → "ship via". */
  function nameOf(e: ts.Expression, scope?: Scope): string {
    e = unwrapExpr(e);
    if (ts.isIdentifier(e)) {
      const c = scope ? lookupConst(e.text, scope) : undefined;
      if (/^[A-Z][A-Z0-9_]+$/.test(e.text) && c && (ts.isStringLiteralLike(c) || ts.isNumericLiteral(c))) return c.text;
      return words(e.text);
    }
    if (ts.isPropertyAccessExpression(e)) {
      if (e.name.text === "length" || e.name.text === "size") return nameOf(e.expression, scope);
      if (e.name.text === "continueAsNewSuggested") return "history long";
      return words(e.name.text);
    }
    if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression)) return words(e.argumentExpression.text);
    if (ts.isCallExpression(e)) {
      const callee = e.expression;
      if (ts.isPropertyAccessExpression(callee) && ["slice", "trim", "toLowerCase", "toUpperCase", "toString", "toFixed"].includes(callee.name.text)) {
        return nameOf(callee.expression, scope);
      }
      const a0 = e.arguments[0];
      if (ts.isIdentifier(callee) && a0) {
        // at(v, "a", "b") reads the last path segment.
        const strs = e.arguments.filter((a) => ts.isStringLiteralLike(a)) as ts.StringLiteral[];
        const lastStr = strs[strs.length - 1];
        if (lastStr && lastStr.text === "length") return strs.length > 1 ? words(strs[strs.length - 2]!.text) : nameOf(a0, scope);
        if (lastStr) return words(lastStr.text);
        if (passthrough.has(callee.text)) return nameOf(a0, scope);
      }
      if (ts.isIdentifier(callee)) return words(callee.text);
    }
    if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || e.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return nameOf(e.left, scope);
    if (ts.isBinaryExpression(e)) {
      const word = ARITH[e.operatorToken.kind];
      if (word) return `${nameOf(e.left, scope)} ${word} ${nameOf(e.right, scope)}`;
    }
    if (ts.isTypeOfExpression(e)) return `type of ${nameOf(e.expression, scope)}`;
    if (ts.isStringLiteralLike(e) || ts.isNumericLiteral(e)) return e.text;
    return clip(text(e), 28);
  }

  /** A template string as a person reads it: `Order ${orderId} late` → "Order {order id} late". */
  function templateText(e: ts.Expression, scope?: Scope): string | null {
    e = unwrapExpr(e);
    if (ts.isStringLiteralLike(e)) return e.text;
    if (ts.isTemplateExpression(e)) {
      let s = e.head.text;
      for (const span of e.templateSpans) {
        const x = unwrapExpr(span.expression);
        const c = ts.isIdentifier(x) && scope ? lookupConst(x.text, scope) : undefined;
        const lit = c && (ts.isStringLiteralLike(c) || ts.isNumericLiteral(c)) && /^[A-Z][A-Z0-9_]+$/.test((x as ts.Identifier).text) ? c.text : null;
        s += `${lit ?? `{${nameOf(span.expression, scope)}}`}${span.literal.text}`;
      }
      return s;
    }
    if (ts.isIdentifier(e)) {
      const c = scope ? lookupConst(e.text, scope) : undefined;
      if (c && (ts.isStringLiteralLike(c) || ts.isTemplateExpression(c))) return templateText(c, scope);
    }
    return null;
  }

  function durationOf(e: ts.Expression | undefined, scope: Scope, depth = 0): string | null {
    if (!e || depth > 6) return null;
    e = unwrapExpr(e);
    if (ts.isStringLiteralLike(e)) return parseDuration(e.text) !== null ? e.text : null;
    if (ts.isNumericLiteral(e)) return durationText(Number(e.text.replace(/_/g, "")));
    if (ts.isIdentifier(e)) return durationOf(lookupConst(e.text, scope), scope, depth + 1);
    if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.BarBarToken || e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
      return durationOf(e.left, scope, depth + 1) ?? durationOf(e.right, scope, depth + 1);
    }
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AsteriskToken) {
      const ms = msOf(e, scope);
      return ms !== null ? durationText(ms) : null;
    }
    // `Math.min(x, "1 hour")` is at most an hour. Any other call is a computation.
    if (ts.isCallExpression(e) && text(e.expression) === "Math.min") {
      for (const a of e.arguments) { const d = durationOf(a, scope, depth + 1); if (d) return `up to ${d.replace(/^up to /, "")}`; }
    }
    return null;
  }
  /** A duration that is fully static, in milliseconds. Null the moment anything is computed. */
  function msOf(e: ts.Expression | undefined, scope: Scope, depth = 0): number | null {
    if (!e || depth > 6) return null;
    e = unwrapExpr(e);
    if (ts.isStringLiteralLike(e)) return parseDuration(e.text);
    if (ts.isNumericLiteral(e)) return Number(e.text.replace(/_/g, ""));
    if (ts.isIdentifier(e)) return msOf(lookupConst(e.text, scope), scope, depth + 1);
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AsteriskToken) {
      const a = msOf(e.left, scope, depth + 1); const b = msOf(e.right, scope, depth + 1);
      return a !== null && b !== null ? a * b : null;
    }
    return null;
  }

  // ── Conditions as questions ──
  const CMP: Record<string, [string, string]> = {
    gt: ["over", "at most"], gte: ["at least", "under"], lt: ["under", "at least"], lte: ["at most", "over"],
    eq: ["is", "is not"], neq: ["is not", "is"], contains: ["contains", "does not contain"],
  };
  const OPS: Partial<Record<ts.SyntaxKind, string>> = {
    [ts.SyntaxKind.GreaterThanToken]: "gt", [ts.SyntaxKind.GreaterThanEqualsToken]: "gte",
    [ts.SyntaxKind.LessThanToken]: "lt", [ts.SyntaxKind.LessThanEqualsToken]: "lte",
    [ts.SyntaxKind.EqualsEqualsEqualsToken]: "eq", [ts.SyntaxKind.EqualsEqualsToken]: "eq",
    [ts.SyntaxKind.ExclamationEqualsEqualsToken]: "neq", [ts.SyntaxKind.ExclamationEqualsToken]: "neq",
  };

  function valueOf(e: ts.Expression, scope: Scope): string {
    e = unwrapExpr(e);
    if (ts.isStringLiteralLike(e)) return e.text;
    if (ts.isNumericLiteral(e)) return e.text.replace(/_/g, "");
    if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(e.operand)) return `-${e.operand.text}`;
    if (e.kind === ts.SyntaxKind.TrueKeyword) return "true";
    if (e.kind === ts.SyntaxKind.FalseKeyword) return "false";
    return nameOf(e, scope);
  }

  function comparison(subject: ts.Expression, op: string, value: ts.Expression | undefined, neg: boolean, scope: Scope): string {
    const s = nameOf(subject, scope);
    const us = unwrapExpr(subject);
    const isLen = ts.isPropertyAccessExpression(us) && (us.name.text === "length" || us.name.text === "size");
    let v = value ? valueOf(value, scope) : "";
    // `id === active?.id`: both sides read "id"; the right one says whose.
    const uv = value ? unwrapExpr(value) : undefined;
    if (uv && v === s && ts.isPropertyAccessExpression(uv)) v = `${nameOf(uv.expression, scope)} ${v}`;
    const emptyish = value && (["\"\"", "''", "null", "undefined"].includes(text(value)));
    if (op === "exists") return neg ? `no ${s}` : `${s} set`;
    if (emptyish && (op === "neq" || op === "eq")) return (op === "neq") !== neg ? `${s} set` : `no ${s}`;
    if (isLen && v === "0" && (op === "gt" || op === "neq")) return neg ? `no ${s}` : `any ${s}`;
    if (isLen && v === "0" && op === "eq") return neg ? `any ${s}` : `no ${s}`;
    const pair = CMP[op];
    if (!pair) return clip(`${s} ${op} ${v}`, 40);
    return `${s} ${neg ? pair[1] : pair[0]} ${v}`;
  }

  function question(e: ts.Expression, scope: Scope, neg = false): string {
    e = unwrapExpr(e);
    if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) return question(e.operand, scope, !neg);
    if (ts.isBinaryExpression(e)) {
      const k = e.operatorToken.kind;
      if (k === ts.SyntaxKind.AmpersandAmpersandToken || k === ts.SyntaxKind.BarBarToken) {
        // `p && f(p.x)`: the presence check is implied by the read.
        const parts = flattenLogical(e, k).filter((p, _i, all) => {
          const u = unwrapExpr(p);
          return !(ts.isIdentifier(u) && all.some((o) => o !== p && new RegExp(`\\b${u.text}\\b`).test(text(o))));
        });
        const isAnd = (k === ts.SyntaxKind.AmpersandAmpersandToken) !== neg;
        return [...new Set(parts.map((p) => question(p, scope, neg)))].join(isAnd ? " and " : " or ");
      }
      const op = OPS[k];
      if (op) return comparison(e.left, op, e.right, neg, scope);
      if (k === ts.SyntaxKind.InstanceOfKeyword) return `${nameOf(e.left, scope)} ${neg ? "is not" : "is"} ${words(text(e.right))}`;
    }
    if (ts.isCallExpression(e)) {
      const c = e.expression;
      if (ts.isPropertyAccessExpression(c) && c.name.text === "test" && ts.isRegularExpressionLiteral(c.expression) && e.arguments[0]) {
        const re = c.expression.text.replace(/^\/|\/[a-z]*$/g, "");
        return `${nameOf(e.arguments[0], scope)} ${neg ? "does not match" : "matches"} "${re}"`;
      }
      if (ts.isPropertyAccessExpression(c) && ["has", "includes"].includes(c.name.text) && e.arguments[0]) {
        return `${nameOf(c.expression, scope)} ${neg ? "lacks" : "has"} ${nameOf(e.arguments[0], scope)}`;
      }
      if (ts.isIdentifier(c)) return neg ? `not ${words(c.text)}` : words(c.text);
      if (ts.isPropertyAccessExpression(c)) {
        const m = c.name.text;
        const a0 = e.arguments[0];
        if ((m === "startsWith" || m === "endsWith") && a0) return `${nameOf(c.expression, scope)} ${neg ? "does not " : ""}${m === "startsWith" ? "start" : "end"}${neg ? "" : "s"} with ${valueOf(a0, scope)}`;
        if (m === "every" || m === "some") return `${neg ? "not " : ""}${m === "every" ? "all" : "any"} ${nameOf(c.expression, scope)} match`;
        if (m === "isArray" && a0) return `${nameOf(a0, scope)} ${neg ? "is not" : "is"} a list`;
        // `x.isReady()`, `timer.hasFired()`: the method is the question.
        const w = words(m);
        if (/^(is|has|have|can|should|are|was|were|did|does) /.test(w)) return neg ? (/^is /.test(w) ? w.replace(/^is /, "not ") : `not ${w}`) : w;
      }
    }
    const s = nameOf(e, scope);
    if (s === "history long") return neg ? "history short" : s;
    // A flag reads as itself ("cancelled", "not cancelled"); a thing as present or absent.
    if (/(^|\s)(ok|done|ready|valid|active|open|empty|enabled|disabled|[a-z]+(ed|able|ible))$/.test(s)) return neg ? `not ${s}` : s;
    return neg ? `no ${s}` : `${s} set`;
  }

  /** Line two of a decision: `{freight} > 100`, operands named, operators kept. */
  function conditionText(e: ts.Expression, scope: Scope): string {
    const SYM: Record<string, string> = { gt: ">", gte: "≥", lt: "<", lte: "≤", eq: "=", neq: "≠", contains: "contains", exists: "is set" };
    const part = (x: ts.Expression): string => {
      const u = unwrapExpr(x);
      if (ts.isPrefixUnaryExpression(u) && u.operator === ts.SyntaxKind.ExclamationToken) {
        const inner = part(u.operand);
        return inner.endsWith(" is set") ? inner.replace(/ is set$/, " is empty") : `not ${inner}`;
      }
      if (ts.isBinaryExpression(u)) {
        const k = u.operatorToken.kind;
        if (k === ts.SyntaxKind.AmpersandAmpersandToken) return `${part(u.left)} and ${part(u.right)}`;
        if (k === ts.SyntaxKind.BarBarToken) return `${part(u.left)} or ${part(u.right)}`;
        const op = OPS[k];
        if (op) return `{${nameOf(u.left, scope)}} ${SYM[op]} ${valueOf(u.right, scope)}`;
      }
      return clip(text(u), 40);
    };
    return clip(part(e), 70);
  }

  function questionLabel(e: ts.Expression, scope: Scope): string {
    return `${cap(clip(question(e, scope), 44))}?`;
  }

  // ── Comment labels ──
  function commentLabel(st: ts.Node): string | null {
    const sf = st.getSourceFile();
    const full = sf.getFullText();
    const ends = ts.isIfStatement(st) || ts.isIterationStatement(st, false) || ts.isTryStatement(st) || ts.isSwitchStatement(st) ? [firstLineEnd(st)] : [st.getEnd(), firstLineEnd(st)];
    // A one-line comment block directly above (no blank line between).
    const ranges = ts.getLeadingCommentRanges(full, st.pos) ?? [];
    if (ranges.length > 0) {
      const last = ranges[ranges.length - 1]!;
      const between = full.slice(last.end, st.getStart());
      const block: ts.CommentRange[] = [];
      for (let i = ranges.length - 1; i >= 0; i--) {
        const r = ranges[i]!;
        const next = block[0];
        if (next && /\n\s*\n/.test(full.slice(r.end, next.pos))) break;
        block.unshift(r);
      }
      if (!/\n\s*\n/.test(between)) {
        // `// @step Label` is a label wherever it sits in the block above.
        for (const r of block) { const m = /^\/\/+\s*@step\s+(.+)$/.exec(full.slice(r.pos, r.end).trim()); if (m) return m[1]!.trim(); }
        if (block.length === 1) {
          const l = cleanComment(full.slice(block[0]!.pos, block[0]!.end));
          if (l) return l;
        }
      }
    }
    // A trailing comment on the statement's first or last line.
    for (const pos of ends) {
      const tr = ts.getTrailingCommentRanges(full, pos) ?? [];
      if (tr[0] && lineOf(st, tr[0].pos) === lineOf(st, pos)) {
        const l = cleanComment(full.slice(tr[0].pos, tr[0].end));
        if (l) return l;
      }
    }
    return null;
  }
  /** Where a trailing comment on the statement's first line starts, by the scanner: a `//` inside a string is not a comment. */
  function firstLineEnd(st: ts.Node): number {
    const start = st.getStart();
    const full = st.getSourceFile().getFullText();
    const nl = full.indexOf("\n", start);
    const lineEnd = nl < 0 ? full.length : nl;
    if (full.slice(start, lineEnd).indexOf("//") < 0) return lineEnd;
    const sc = ts.createScanner(ts.ScriptTarget.Latest, false, st.getSourceFile().languageVariant, full.slice(start, lineEnd));
    let last = start;
    for (let k = sc.scan(); k !== ts.SyntaxKind.EndOfFileToken; k = sc.scan()) {
      if (k === ts.SyntaxKind.SingleLineCommentTrivia) return last;
      if (k !== ts.SyntaxKind.WhitespaceTrivia && k !== ts.SyntaxKind.MultiLineCommentTrivia) last = start + sc.getTokenEnd();
    }
    return lineEnd;
  }
  /**
   * A comment as a step label, when it reads like one. `@step Label` always does. Otherwise
   * it has to be short and name the step: notes to the next developer (a sentence, a caveat,
   * code, a TODO, a lint directive) are not labels.
   */
  function cleanComment(raw: string): string | null {
    if (raw.startsWith("/*")) {
      if (/\n/.test(raw)) return null;
      raw = raw.replace(/^\/\*\*?|\*\/$/g, "");
    } else raw = raw.replace(/^\/\/+/, "");
    let s = raw.trim();
    const step = /^@step\s+(.+)$/.exec(s);
    if (step) return step[1]!.trim();
    // `2) Wait for opens to land (survives restarts).`: the list marker and a closing aside in brackets are not part of the name.
    s = s.replace(/^(?:\d+[.)]|[-*•]|step\s+\d+\s*[:.)-]?)\s+/i, "").replace(/\s*\([^()]*\)\s*\.?$/, "").trim();
    // A capitalised phrase is written as a title; a lower-case one is a label only when it is a few words.
    if (!s || /[─━]|={3,}/.test(s) || s.length > 60 || (/^[^A-Z]/.test(s) && s.split(/\s+/).length > 6)) return null;
    if (/^(eslint|@ts-|ts-|prettier|TODO|FIXME|HACK|XXX|NOTE\b|NB\b|istanbul|c8|biome|v8|deno-|@|#)/i.test(s)) return null;
    // Code, or prose about code.
    if (/[`(){}\[\];=<>]|=>|https?:|\w\.\w|\w\(/.test(s) || /[.!?]\s+\S/.test(s) || /[,:]$/.test(s)) return null;
    // A remark, not a name: it opens the way a sentence about the code does.
    if (/^(this|that|these|those|it|its|it's|we|i|you|they|there|here|if|when|while|because|since|so|but|and|or|also|then|otherwise|else|must|should|shouldn't|can|can't|cannot|could|would|may|might|will|won't|don't|do not|does|doesn't|never|always|only|just|see|e\.g|i\.e|in case|for now|no need|not|make sure|ensure that|assume|assumes|returns?|temporary|workaround|same as|unless|until|why|how|what)\b/i.test(s)) return null;
    return s.replace(/\.$/, "");
  }

  // ── Small readers ──
  function prop(o: ts.Expression | undefined, key: string): ts.Expression | undefined {
    const u = o ? unwrapExpr(o) : undefined;
    if (!u || !ts.isObjectLiteralExpression(u)) return undefined;
    for (const p of u.properties) {
      if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) && p.name.text === key) return p.initializer;
      if (ts.isShorthandPropertyAssignment(p) && p.name.text === key) return p.name;
    }
    return undefined;
  }
  /** An options object, through one constant. `withStepSummary("Label", {..})` reads as its options plus a summary. */
  function summaryOf(o: ts.Expression | undefined, scope: Scope): string | undefined {
    if (!o) return undefined;
    let u = unwrapExpr(o);
    if (ts.isIdentifier(u)) { const c = lookupConst(u.text, scope); if (c) u = unwrapExpr(c); }
    if (ts.isCallExpression(u) && ts.isIdentifier(u.expression) && u.expression.text === "withStepSummary" && u.arguments[0]) {
      return staticString(u.arguments[0], scope) ?? undefined;
    }
    const s = prop(u, "summary") ?? prop(u, "staticSummary");
    return s ? staticString(s, scope) ?? undefined : undefined;
  }
  function optionsObject(o: ts.Expression | undefined, scope: Scope): ts.Expression | undefined {
    if (!o) return undefined;
    let u = unwrapExpr(o);
    if (ts.isIdentifier(u)) { const c = lookupConst(u.text, scope); if (c) u = unwrapExpr(c); }
    if (ts.isCallExpression(u) && ts.isIdentifier(u.expression) && u.expression.text === "withStepSummary") return u.arguments[1] ? optionsObject(u.arguments[1], scope) : undefined;
    return u;
  }

  function helpersFor(scope: Scope): RuleHelpers {
    return {
      words, cap, clip, plural, kebab, verbNoun,
      text: (e) => text(e),
      template: (e) => (e ? templateText(e, scope) : null),
      nameOf: (e) => nameOf(e, scope),
      valueOf: (e) => valueOf(e, scope),
      prop,
      duration: (e) => durationOf(e, scope),
      constOf: (e) => { let u = unwrapExpr(e); for (let i = 0; i < 6 && ts.isIdentifier(u); i++) { const c = lookupConst(u.text, scope); if (!c) break; u = unwrapExpr(c); } return u; },
      chainOf: (e) => { const c = chainOf(e, scope); return c && c.root.t === "ext" ? { module: c.root.module, path: pathOf(c), chain: c.segs } : null; },
      unwrap: unwrapExpr,
    };
  }

  // ── Steps ──
  /** What a call is, when it is a step. `quiet`: not a step and not looked into. */
  type Spec =
    | { t: "step"; draft: Omit<Draft, "loc" | "sites">; terminal?: boolean; skipArgs?: boolean }
    | { t: "each"; region: Omit<RDraft, "loc">; body: ts.Expression | undefined; parallel: boolean }
    | { t: "wrapper"; rule: NonNullable<StepRule["wrapper"]> }
    | { t: "quiet" };

  function step(kind: NodeKind, key: string, label: string, detail: string, extra: Partial<Draft> = {}): Spec {
    return { t: "step", draft: { kind, key, label, detail, labelSource: "derived", ...extra } };
  }

  function activityStep(name: string, local: boolean, proxyOptions: ts.Expression | undefined, proxyScope: Scope, callOptions: ts.Expression | undefined, scope: Scope): Spec {
    const own = summaryOf(callOptions, scope);
    const inherited = summaryOf(proxyOptions, proxyScope);
    const summary = own ?? inherited;
    const queue = prop(optionsObject(callOptions, scope), "taskQueue") ?? prop(optionsObject(proxyOptions, proxyScope), "taskQueue");
    const q = queue ? staticString(queue, scope) : null;
    return step("activity", `activity:${name}`, own ?? cap(words(name)), [local ? "local activity" : "activity", name, q ? `queue ${q}` : null].filter(Boolean).join(" · "), {
      ...(local ? { subtype: "local" } : {}), name, callee: `activity:${name}`,
      ...(summary ? { summary } : {}), ...(own ? { labelSource: "summary" as const, explicit: true } : {}),
    });
  }

  function labelFrom(spec: LabelSpec | undefined, info: CallInfo): string | null {
    if (spec === undefined) return null;
    if (typeof spec === "string") return spec.replace(/\$member/g, words(info.member));
    if (Array.isArray(spec)) { for (const s of spec) { const l = labelFrom(s, info); if (l) return l; } return null; }
    if ("member" in spec) return spec.member === "verb-noun" ? verbNoun(info.member) : cap(words(info.member));
    const a = info.args[spec.arg];
    if (!a) return null;
    const target = spec.prop ? info.h.prop(a, spec.prop) : a;
    return target ? info.h.template(target) : null;
  }

  function ruleMatches(rule: StepRule, info: CallInfo): boolean {
    const m = rule.match;
    if (typeof m === "function") return m(info);
    // A computed member (`actions[name]`) matches no pattern: it is an unknown, decided below.
    if (info.chain.some((seg) => seg.dynamic)) return false;
    if (m.callee !== undefined) return matchPath(m.callee, info.text.replace(/\s+/g, "").split("."));
    if (m.name === undefined) return false;
    if (m.import !== undefined && info.module !== null && !(Array.isArray(m.import) ? m.import : [m.import]).includes(info.module)) return false;
    return matchPath(m.name, info.path);
  }

  function fromRule(rule: StepRule, info: CallInfo): Spec | null {
    if (rule.ignore) return { t: "quiet" };
    if (rule.wrapper) return { t: "wrapper", rule: rule.wrapper };
    const o: StepOverride | null | undefined | void = rule.build ? rule.build(info) : {};
    if (o === null) return null;
    const ov = o ?? {};
    if (rule.each) {
      const label = ov.eachLabel ?? labelFrom(rule.each.label, info) ?? `For each ${info.args[rule.each.over ?? 0] ? words(info.h.nameOf(info.args[rule.each.over ?? 0]!)) : "item"}`;
      return {
        t: "each", body: info.args[rule.each.body], parallel: !!rule.each.parallel,
        region: { fixedLabel: true, kind: rule.each.parallel ? "parallel" : "loop", subtype: rule.subtype ?? ov.subtype ?? "for-each", label, detail: clip(ov.eachDetail ?? labelFrom(rule.each.detail, info) ?? "", 90) },
      };
    }
    const kind = ov.kind ?? rule.kind ?? "activity";
    const name = ov.name ?? labelFrom(rule.name, info) ?? info.member;
    const explicit = ov.label !== undefined ? !!ov.explicitLabel : false;
    const ruleLabel = ov.label === undefined ? labelFrom(rule.label, info) : null;
    const label = ov.label ?? ruleLabel ?? cap(words(info.member));
    const arms = ov.arms ?? rule.arms;
    const authored = explicit || (ruleLabel !== null && rule.label !== undefined && labelIsAuthored(rule.label));
    return {
      t: "step", terminal: ov.terminal ?? rule.terminal,
      draft: {
        kind, key: `${kind}:${name}`, label: clip(label, 80), labelSource: authored ? "adapter" : "derived",
        detail: clip(ov.detail ?? labelFrom(rule.detail, info) ?? info.name, 90),
        ...(ov.subtype ?? rule.subtype ? { subtype: ov.subtype ?? rule.subtype } : {}),
        name, callee: info.name,
        ...(ov.summary ? { summary: ov.summary } : {}),
        ...(arms ? { fold: foldOf(arms) } : {}),
        ...(ov.noun ? { noun: ov.noun } : {}),
        ...(authored ? { explicit: true } : {}),
        ...(ov.noCommentLabel ? { noComment: true } : {}),
      },
    };
  }
  /** A label read from an argument was written by a person; one read off the member name was not. */
  function labelIsAuthored(spec: LabelSpec): boolean {
    if (typeof spec === "string") return false;
    if (Array.isArray(spec)) return spec.some(labelIsAuthored);
    return "arg" in spec;
  }
  function foldOf(a: ArmsSpec): Fold {
    return { truthy: [slug(a.truthy) || "yes", a.truthy], falsy: [slug(a.falsy) || "no", a.falsy], ...(a.via ? { via: a.via } : {}) };
  }

  const WAIT_FOLD: Fold = { truthy: ["received", "received"], falsy: ["timeout", "timed out"] };

  /** Temporal's own workflow API. */
  function temporalStep(info: CallInfo, ctx: Ctx): Spec | null {
    const scope = ctx.scope;
    const a = info.args;
    switch (info.name) {
      case "sleep": {
        const summary = summaryOf(a[1], scope);
        const d = durationOf(a[0], scope);
        const ms = msOf(a[0], scope);
        // A length worked out at run time is said to be so, never shown as a number.
        // `sleep(Math.min(x, cap))` is computed too: the cap is the most it can be, said on line two.
        const capped = !!d && d.startsWith("up to ");
        return step("timer", "timer", summary ?? (d && !capped ? `Wait ${d}` : "Wait, time computed"), capped ? `durable timer · at most ${d!.slice(6)}` : d ? "durable timer" : `durable timer · ${a[0] ? clip(text(a[0]), 40) : "no duration"}`, {
          callee: "sleep", ...(ms !== null && !capped ? { durationMs: ms } : {}), ...(summary ? { summary, labelSource: "summary" as const, explicit: true } : {}),
        });
      }
      case "condition": {
        const pred = a[0];
        if (!pred) return null;
        const pc = chainOf(pred, scope);
        // `condition(allHandlersFinished)`: the drain before the run ends or continues as new.
        if (isT(pc, "allHandlersFinished") || isT(chainOf(predicateBody(pred, scope), scope), "allHandlersFinished")) {
          return step("wait", "wait", "Wait until all handlers finished", "signal and update handlers still running", { subtype: "handlers", callee: "condition:handlers" });
        }
        const msgs = messagesRead(pred, ctx);
        const timeout = a[1] ? durationOf(a[1], scope) ?? "a timeout" : null;
        const ms = a[1] ? msOf(a[1], scope) : null;
        const summary = summaryOf(a[2], scope);
        const named = msgs.filter((m) => m.name !== null) as Array<{ kind: MessageKind; name: string }>;
        const label = named.length > 0
          ? `Wait for ${named.map((m) => words(m.name)).join(" or ")}`
          : `Wait until ${clip(question(predicateBody(pred, scope), scope), 36)}`;
        const kinds = [...new Set(named.map((m) => m.kind))];
        const detail = [named.length > 0 ? (named.length === 1 ? `${named[0]!.kind} ${named[0]!.name}` : kinds.map((k) => `${k}s`).join(" / ")) : null, timeout ? (timeout.startsWith("up to") ? timeout : `up to ${timeout}`) : null].filter(Boolean).join(" · ");
        return step("wait", "wait", summary ?? label, detail || "durable wait", {
          subtype: "condition", callee: "condition",
          ...(named.length > 0 ? { waitsFor: named.map((m) => m.name) } : {}),
          ...(ms !== null ? { durationMs: ms } : {}),
          ...(a[1] ? { fold: WAIT_FOLD, timeout: true as const } : {}),
          ...(summary ? { summary, labelSource: "summary" as const, explicit: true } : {}),
        });
      }
      case "startChild":
      case "executeChild": {
        const fn = info.name;
        const started = a[0] && ts.isIdentifier(unwrapExpr(a[0])) ? lookupFn((unwrapExpr(a[0]) as ts.Identifier).text, scope) : undefined;
        if (started) startedAsChild.add(started.fn);
        const wt = a[0] ? staticString(a[0], scope) ?? templateText(a[0], scope) ?? childTypeName(a[0], scope) : null;
        const isStatic = a[0] ? staticString(a[0], scope) !== null || ts.isIdentifier(unwrapExpr(a[0])) : false;
        const exp = wt ? wt.split(".").pop() ?? wt : "child workflow";
        const summary = summaryOf(a[1], scope);
        return step("child", wt && isStatic ? `child:${wt}` : "child", summary ?? `${fn === "startChild" ? "Start" : "Run"} ${words(exp).replace(fn === "startChild" ? /^start (?=\S)/ : /^run (?=\S)/, "")}`, `child workflow ${clip(wt ?? "chosen at run time", 60)}`, {
          subtype: fn === "startChild" ? "start" : "execute", callee: fn, ...(wt && isStatic ? { name: wt } : {}),
          ...(summary ? { summary, labelSource: "summary" as const, explicit: true } : {}),
        });
      }
      case "setTimeout": {
        // Inside the workflow sandbox the SDK makes `setTimeout` a durable timer.
        if (info.module !== null || !ctx.wf.honest) return null;
        const d = durationOf(a[1], scope);
        const ms = msOf(a[1], scope);
        return { t: "step", skipArgs: true, draft: { kind: "timer", key: "timer", label: d && !d.startsWith("up to ") ? `Wait ${d}` : "Wait, time computed", labelSource: "derived", detail: d?.startsWith("up to ") ? `durable timer · setTimeout · at most ${d.slice(6)}` : "durable timer · setTimeout", callee: "setTimeout", ...(ms !== null && d && !d.startsWith("up to ") ? { durationMs: ms } : {}) } };
      }
      case "continueAsNew":
      case "makeContinueAsNewFunc.()":
        return { t: "step", terminal: true, draft: { kind: "continue-as-new", key: "continue-as-new", label: "Continue as new", labelSource: "derived", detail: "fresh history, same workflow id", callee: "continueAsNew" } };
      case "patched": {
        const id = a[0] ? staticString(a[0], scope) : null;
        return step("marker", id ? `marker:${id}` : "marker", `Version gate ${id ?? "(computed)"}`, "patched: new code for new runs, old code on replay", {
          subtype: "patch", callee: "patched", ...(id ? { name: id } : {}), fold: { truthy: ["patched", "patched"], falsy: ["original", "original"] },
        });
      }
      case "deprecatePatch": {
        const id = a[0] ? staticString(a[0], scope) : null;
        return step("marker", id ? `marker:${id}` : "marker", `Patch ${id ?? "(computed)"} deprecated`, "deprecatePatch: the old branch is gone", { subtype: "deprecate-patch", callee: "deprecatePatch", ...(id ? { name: id } : {}) });
      }
      case "getExternalWorkflowHandle.signal":
      case "startChild.signal":
        return signalStep(info.args, ctx, info.name.startsWith("startChild") ? "a child" : "another workflow");
      case "getExternalWorkflowHandle.cancel":
        return step("signal", "signal:cancel", "Cancel workflow", "cancel another workflow", { subtype: "cancel", callee: "cancel" });
      case "startChild.result":
        return step("wait", "wait", "Wait for child", "child workflow result", { subtype: "child-result", callee: "result" });
    }
    // Nexus: `createNexusServiceClient({ service, endpoint }).executeOperation(op, ..)`.
    if (/^createNexus(Service)?Client\./.test(info.name)) {
      const m = info.path[1];
      const client = info.chain[0]?.args?.[0];
      const ep = client ? prop(client, "endpoint") : undefined;
      const endpoint = ep ? staticString(ep, scope) : null;
      const opArg = info.chain[1]?.args?.[0] ?? a[0];
      const op = opArg ? staticString(opArg, scope) ?? (ts.isPropertyAccessExpression(unwrapExpr(opArg)) ? (unwrapExpr(opArg) as ts.PropertyAccessExpression).name.text : null) : null;
      const where = [op ?? "operation chosen at run time", endpoint ? `endpoint ${endpoint}` : null].filter(Boolean).join(" · ");
      const summary = summaryOf(a[2], scope);
      if (info.path.length === 2 && (m === "executeOperation" || m === "startOperation")) {
        return step("activity", op ? `nexus:${op}` : "nexus", summary ?? `${m === "startOperation" ? "Start " : ""}${op ? (m === "startOperation" ? words(op) : cap(words(op))) : "Nexus operation"}`, `nexus operation · ${where}`, {
          subtype: m === "startOperation" ? "nexus-start" : "nexus", callee: `nexus:${m}`, ...(op ? { name: op } : {}), ...(summary ? { summary, labelSource: "summary" as const, explicit: true } : {}),
        });
      }
      if (info.path.length === 3 && m === "startOperation" && info.path[2] === "result") {
        return step("wait", "wait", `Wait for ${op ? words(op) : "the operation"}`, "nexus operation result", { subtype: "nexus-result", callee: "nexus:result" });
      }
    }
    if (info.path.length === 1 && TEMPORAL_QUIET.has(info.name)) return { t: "quiet" };
    if (info.path[0] === "log" && info.path.length === 2) return { t: "quiet" };
    return null;
  }

  function signalStep(args: readonly ts.Expression[], ctx: Ctx, to: string): Spec {
    const def = args[0];
    let name: string | null = null;
    if (def) {
      const c = chainOf(def, ctx.scope);
      name = c && c.root.t === "message" ? c.root.m.name : staticString(def, ctx.scope);
    }
    const shown = name ?? (def && ts.isIdentifier(def) ? def.text : "a signal");
    // The name is a run-time value: the signal is real, which one is not known.
    if (!name && def && !(chainOf(def, ctx.scope)?.root.t === "message")) {
      return step("unknown", "unknown", "Signal chosen at run time", clip(`signal named by ${text(def)} → ${to}`, 90), { unknown: { code: "computed-name", message: "the signal name is computed at run time" }, callee: "signal[]" });
    }
    return step("signal", name ? `signal:${name}` : "signal", `Signal ${words(shown)}`, `signal ${shown} → ${to}`, { subtype: "signal", callee: "signal", ...(name ? { name } : {}) });
  }

  function childTypeName(e: ts.Expression, scope: Scope): string | null {
    const u = unwrapExpr(e);
    if (ts.isIdentifier(u)) { const f = lookupFn(u.text, scope); return f ? f.name : u.text; }
    return null;
  }

  const specCache = new Map<ts.CallExpression, Spec | null>();
  /** One call as a step, or null when it is not one. */
  function specOf(call: ts.CallExpression, ctx: Ctx): Spec | null {
    // A condition's label depends on which handlers are registered: never cached.
    if (ctx.nocache) return classify(call, ctx);
    const cached = specCache.get(call);
    if (cached !== undefined && !(cached && cached.t === "step" && cached.draft.callee === "condition")) return cached;
    const s = classify(call, ctx);
    specCache.set(call, s);
    return s;
  }

  function classify(call: ts.CallExpression, ctx: Ctx): Spec | null {
    const scope = ctx.scope;
    const base = chainOf(call.expression, scope);
    if (!base) return memberFallback(call, ctx);
    const r = base.root;

    // An activity, by name, alias, or through its proxy.
    if (r.t === "activity") {
      if (base.segs.length === 0) return activityStep(r.name, r.local, r.options, r.scope, undefined, scope);
      if (base.segs.length === 1 && base.segs[0]!.name === "executeWithOptions") return activityStep(r.name, r.local, r.options, r.scope, call.arguments[0], scope);
      return memberFallback(call, ctx);
    }
    if (r.t === "proxy") {
      const s0 = base.segs[0];
      if (s0?.dynamic && base.segs.length === 1) {
        return step("unknown", "unknown", "Activity chosen at run time", clip(`${text(call.expression)}: the activity name is a runtime value`, 90), { unknown: { code: "computed-name", message: "the activity name is computed at run time" }, callee: "activity[]" });
      }
      return memberFallback(call, ctx);
    }
    if (r.t === "unresolved" && base.segs.length === 0) {
      return step("unknown", "unknown", cap(words(r.name === "default" ? text(call.expression) : r.name)), clip(`imported from ${r.spec}, which could not be read`, 90), { unknown: { code: "unresolved-import", message: `the import "${r.spec}" could not be resolved, so its steps are not known` }, callee: `unresolved:${r.spec}#${r.name}` });
    }
    if (r.t !== "ext") {
      // Not an import: only rules that match the callee as written (or by function) can apply.
      const written = text(call.expression).replace(/\s+/g, "");
      if (rules.length > 0 && /^[\w$.]+$/.test(written)) {
        const path = written.split(".");
        const info: CallInfo = { module: null, name: written, path, member: path[path.length - 1]!, chain: path.map((name) => ({ name })), args: call.arguments, node: call, text: text(call.expression), h: helpersFor(scope) };
        for (const rule of rules) {
          if (typeof rule.match !== "function" && rule.match.callee === undefined) continue;
          if (!ruleMatches(rule, info)) continue;
          const s = fromRule(rule, info);
          if (s) return s;
        }
      }
      return memberFallback(call, ctx);
    }

    const c = called(base, call.arguments);
    const path = pathOf(c);
    const info: CallInfo = {
      module: r.module, name: path.join("."), path, member: path[path.length - 1] ?? "", chain: c.segs,
      args: call.arguments, node: call, text: text(call.expression), h: helpersFor(scope),
    };
    for (const rule of rules) {
      if (!ruleMatches(rule, info)) continue;
      const s = fromRule(rule, info);
      if (s) return s;
    }
    if (isTemporalModule(r.module)) { const s = temporalStep(info, ctx); if (s) return s; }

    // `actions[name](..)`: a step whose identity is decided at run time.
    const dyn = c.segs.findIndex((s) => s.dynamic);
    if (dyn > 0 && dyn === c.segs.length - 1) {
      const prefix = path.slice(0, dyn);
      const probe = [...prefix, "\u0001"];
      const hit = rules.some((rule) => typeof rule.match !== "function" && rule.match.name !== undefined && !rule.ignore
        && (rule.match.import === undefined || r.module === null || (Array.isArray(rule.match.import) ? rule.match.import : [rule.match.import]).includes(r.module))
        && matchPath(rule.match.name.replace(/\*/g, "\u0001"), probe));
      if (hit) {
        const ns = prefix[prefix.length - 1]!;
        return step("unknown", "unknown", `${cap(ns.replace(/s$/, ""))} chosen at run time`, clip(`${info.text}: the name is a runtime value`, 90), { unknown: { code: "computed-name", message: "the member name is computed at run time" }, callee: `${prefix.join(".")}[]` });
      }
    }
    return memberFallback(call, ctx);
  }

  /** Handles whose origin the parser cannot see (`h => h.result()`): read by the member name. */
  function memberFallback(call: ts.CallExpression, ctx: Ctx): Spec | null {
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee)) return null;
    // A guess by name is only made in code that is tied to Temporal: `handle.result()` in client code is not a workflow's wait.
    if (!ctx.wf.honest) return null;
    const m = callee.name.text;
    const owner = chainOf(callee.expression, ctx.scope);
    if (owner && (owner.root.t === "ext" && owner.segs.length === 1 && owner.root.module === null && /^[A-Z]/.test(owner.segs[0]!.name))) return null; // a global class: AbortSignal.x
    if (m === "signal" && call.arguments[0]) {
      const to = ts.isCallExpression(unwrapExpr(callee.expression)) ? "another workflow" : words(text(callee.expression));
      return signalStep(call.arguments, ctx, to);
    }
    if (m === "result" && call.arguments.length === 0) {
      return step("wait", "wait", "Wait for child", "child workflow result", { subtype: "child-result", callee: "result" });
    }
    return null;
  }

  function draftOf(spec: Extract<Spec, { t: "step" }>, anchor: ts.Node): Draft {
    return { ...spec.draft, loc: locOf(anchor) };
  }

  /** Stamp a step with the call expression it was read from. */
  function sited(item: Item, call: ts.Node, ctx: Ctx): Item {
    if (withSites && item.t === "node") item.node.sites = [{ file: fileOf(call), pos: call.getStart(), end: call.getEnd(), via: ctx.via }];
    return item;
  }

  /** Two sequences read from identical text: the kept one takes the dropped one's call sites. */
  function absorbSites(keep: Seq, drop: Seq): void {
    keep.items.forEach((k, i) => {
      const d = drop.items[i];
      if (!d || d.t !== k.t) return;
      if ((k.t === "node" || k.t === "branch") && (d.t === "node" || d.t === "branch") && d.node.sites) {
        k.node.sites = [...(k.node.sites ?? []), ...d.node.sites];
      }
      if (k.t === "branch" && d.t === "branch") k.arms.forEach((a, j) => { if (d.arms[j]) absorbSites(a.seq, d.arms[j]!.seq); });
      if ((k.t === "group" || k.t === "try" || k.t === "frame" || k.t === "fin") && (d.t === "group" || d.t === "try" || d.t === "frame" || d.t === "fin")) absorbSites(k.body, d.body);
      if (k.t === "fork" && d.t === "fork") k.arms.forEach((a, j) => { if (d.arms[j]) absorbSites(a, d.arms[j]!); });
    });
  }

  function predicateBody(pred: ts.Expression, scope: Scope): ts.Expression {
    let u = unwrapExpr(pred);
    if (ts.isIdentifier(u)) { const f = lookupFn(u.text, scope); if (f) u = f.fn as unknown as ts.Expression; }
    if ((ts.isArrowFunction(u) || ts.isFunctionExpression(u)) && !ts.isBlock(u.body)) return u.body as ts.Expression;
    return unwrapExpr(pred);
  }

  // ── Messages: which handler writes what a wait reads ──
  function messageOf(def: ts.Expression, scope: Scope): Message | null {
    const c = chainOf(def, scope);
    return c && c.root.t === "message" && c.segs.length === 0 ? c.root.m : null;
  }

  function registerHandler(n: ts.CallExpression, ctx: Ctx, walkBody: boolean): void {
    const wf = ctx.wf;
    const def = n.arguments[0];
    const hArg = n.arguments[1];
    if (!def || !hArg) return;
    if (unwrapExpr(hArg).kind === ts.SyntaxKind.UndefinedKeyword || (ts.isIdentifier(unwrapExpr(hArg)) && (unwrapExpr(hArg) as ts.Identifier).text === "undefined")) return;
    const m = messageOf(def, ctx.scope);
    let h: FnRef | undefined;
    const hu = unwrapExpr(hArg);
    if (ts.isArrowFunction(hu) || ts.isFunctionExpression(hu)) h = { fn: hu, scope: ctx.scope, name: m?.name ?? "handler" };
    else if (ts.isIdentifier(hu)) h = lookupFn(hu.text, ctx.scope);
    if (m && m.kind !== "query" && m.name !== null) {
      for (const id of writtenIdentifiers(h?.fn ?? hArg)) {
        const list = wf.handlerWrites.get(id) ?? [];
        if (!list.some((x) => x.name === m.name)) list.push(m);
        wf.handlerWrites.set(id, list);
      }
    }
    if (!walkBody || wf.handlerNodes.has(n)) return;
    wf.handlerNodes.add(n);
    const entry: HandlerDraft = !m
      ? { kind: "signal", unknown: { code: "unresolved-handler", message: `the handler's definition (${clip(text(def), 40)}) could not be resolved to a defineSignal / defineUpdate / defineQuery` }, loc: locOf(n), node: n }
      : m.name === null
        ? { kind: m.kind, unknown: { code: "computed-name", message: "the message name is computed at run time" }, loc: locOf(n), node: n }
        : { kind: m.kind, name: m.name, loc: locOf(n), node: n };
    if (h && !ctx.inline.has(h.fn)) {
      const body = bodySeq(h, { ...ctx, inline: new Set([...ctx.inline, h.fn]), inHelper: true, inCatch: false }, true);
      // A query must be pure: a step inside one is drawn as unknown, with that reason.
      if (entry.kind === "query") impure(body);
      if (body.items.length > 0) entry.body = { items: body.items, ends: false };
    }
    const twin = wf.handlers.find((x) => x.kind === entry.kind && x.name === entry.name && x.name !== undefined);
    if (twin) { if (!twin.body && entry.body) twin.body = entry.body; return; }
    wf.handlers.push(entry);
  }

  function impure(seq: Seq): void {
    for (const it of seq.items) {
      if (it.t === "node" || it.t === "branch") {
        if (it.node.kind !== "decision" && it.node.kind !== "end") {
          it.node.kind = "unknown";
          it.node.key = "unknown";
          it.node.unknown = { code: "query-step", message: "a query handler must not run steps; Temporal rejects this at run time" };
          it.node.detail = "queries cannot run steps";
          delete it.node.subtype; delete it.node.name; delete it.node.sites; delete it.node.fold;
        }
        if (it.t === "branch") for (const a of it.arms) impure(a.seq);
      } else if (it.t === "fork") for (const a of it.arms) impure(a);
      else { impure(it.body); if (it.t === "try" || it.t === "fin") impure(it.lane.body); }
    }
  }

  function prepassHandlers(body: ts.Node, ctx: Ctx): void {
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && isT(chainOf(n.expression, ctx.scope), "setHandler")) registerHandler(n, ctx, false);
      ts.forEachChild(n, visit);
    };
    visit(body);
  }

  function writtenIdentifiers(n: ts.Node): Set<string> {
    const out = new Set<string>();
    const rootName = (e: ts.Expression): string | null => {
      let x = unwrapExpr(e);
      while (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) x = unwrapExpr(x.expression);
      return ts.isIdentifier(x) ? x.text : null;
    };
    const visit = (x: ts.Node) => {
      if (ts.isBinaryExpression(x) && x.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && x.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        const r = rootName(x.left); if (r) out.add(r);
      }
      if ((ts.isPostfixUnaryExpression(x) || ts.isPrefixUnaryExpression(x)) && (x.operator === ts.SyntaxKind.PlusPlusToken || x.operator === ts.SyntaxKind.MinusMinusToken)) {
        const r = rootName(x.operand); if (r) out.add(r);
      }
      if (ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression) && ["push", "set", "add", "delete", "shift", "unshift", "splice", "clear", "resolve", "reject"].includes(x.expression.name.text)) {
        const r = rootName(x.expression.expression); if (r) out.add(r);
      }
      ts.forEachChild(x, visit);
    };
    visit(n);
    return out;
  }

  function messagesRead(pred: ts.Expression, ctx: Ctx): Message[] {
    const ids = new Set<string>();
    const seen = new Set<string>();
    const visit = (x: ts.Node) => {
      if (ts.isIdentifier(x)) {
        ids.add(x.text);
        const f = lookupFn(x.text, ctx.scope);
        if (f && !seen.has(x.text)) { seen.add(x.text); visit(f.fn); }
      }
      ts.forEachChild(x, visit);
    };
    visit(pred);
    const out: Message[] = [];
    for (const id of ids) for (const m of ctx.wf.handlerWrites.get(id) ?? []) if (!out.some((o) => o.name === m.name)) out.push(m);
    return out;
  }

  // ── Expressions: steps in evaluation order ──
  /** `how`: the value is awaited (true) or returned (`ret`), so a call that cannot be followed may hide steps. */
  function walkExpr(e: ts.Expression | undefined, anchor: ts.Node, ctx: Ctx, how: boolean | "ret" = false): Item[] {
    if (!e) return [];
    // `await done` on a Trigger is a wait.
    const awaited = ts.isAwaitExpression(skipParens(e));
    if (awaited) how = true;
    e = unwrapExpr(e);
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return [];
    // `yield* run()` hands the work to what the call returns.
    if (ts.isYieldExpression(e) && e.asteriskToken && e.expression) return consumed(e.expression, anchor, ctx);
    if (awaited && ts.isIdentifier(e)) {
      const t = triggerWait(e, anchor, ctx); if (t) return [t];
      // `await work`: a promise started earlier is joined here.
      const p = takePending(e.text, ctx, true); if (p) return p;
      // `await timer` on an instance of a class: what it waits for is inside the class.
      const c = chainOf(e, ctx.scope);
      if (c && c.root.t === "instance" && c.segs.length === 0 && ctx.wf.honest) {
        return [unknownItem(`Wait for ${words(e.text)}`, `not followed: awaits an instance of ${c.root.decl.name?.text ?? "a class"}`, `the workflow awaits an instance of ${c.root.decl.name?.text ?? "a class"}; what that waits for is inside the class and is not followed`, e, anchor, ctx)];
      }
      // `const run = sdk.start(); ..; await run`: a promise from a module the analyser does not read.
      if (c && c.root.t === "ext" && c.segs.length > 0) return consumed(e, anchor, ctx);
    }
    // `await CancellationScope.current().cancelRequested`: parked until the run is cancelled.
    if (awaited && ts.isPropertyAccessExpression(e) && e.name.text === "cancelRequested" && isT(chainOf(e.expression, ctx.scope), "CancellationScope.current")) {
      return [{ t: "node", node: { kind: "wait", key: "wait", subtype: "cancellation", label: "Wait for cancellation", labelSource: "derived", detail: "until this scope is cancelled", loc: locOf(anchor), callee: "cancelRequested" } }];
    }
    // `a && (await b())`, `x ?? (await y())`: the right side runs only some of the time.
    if (ts.isBinaryExpression(e) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(e.operatorToken.kind)) {
      const left = walkExpr(e.left, anchor, ctx, how);
      const right = walkExpr(e.right, anchor, ctx, how);
      if (right.length === 0) return left;
      const and = e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken;
      // The left side's own step folds when it can (`(await condition(..)) && ..`); otherwise a decision on it.
      const d: Draft = { kind: "decision", key: "decision", subtype: "if", label: questionLabel(e.left, ctx.scope), labelSource: "derived", detail: conditionText(e.left, ctx.scope), loc: locOf(e) };
      return [...left, makeBranch(d, [
        { id: "yes", label: "yes", seq: { items: and ? right : [], ends: false }, key: "" },
        { id: "no", label: "no", seq: { items: and ? [] : right, ends: false }, key: "" },
      ])];
    }
    // `new Tool({ execute: async () => {..} })`: callbacks handed to a constructor.
    if (ts.isNewExpression(e)) {
      const out: Item[] = [];
      // `new Promise((resolve) => setTimeout(resolve, ms))`: the executor runs at once.
      if (ts.isIdentifier(e.expression) && e.expression.text === "Promise" && e.arguments?.[0]) return callbackSeq(e.arguments[0], ctx)?.items ?? [];
      for (const a of e.arguments ?? []) { out.push(...walkExpr(a, anchor, ctx)); out.push(...handedOver(a, anchor, ctx)); }
      return out;
    }
    if (ts.isConditionalExpression(e)) {
      const c = walkExpr(e.condition, anchor, ctx);
      const a = walkExpr(e.whenTrue, anchor, ctx, how);
      const b = walkExpr(e.whenFalse, anchor, ctx, how);
      if (a.length === 0 && b.length === 0) return c;
      const d: Draft = { kind: "decision", key: "decision", subtype: "if", label: questionLabel(e.condition, ctx.scope), labelSource: "derived", detail: conditionText(e.condition, ctx.scope), loc: locOf(e) };
      return [...c, makeBranch(d, [
        { id: "yes", label: "yes", seq: { items: a, ends: false }, key: text(e.whenTrue) },
        { id: "no", label: "no", seq: { items: b, ends: false }, key: text(e.whenFalse) },
      ])];
    }
    if (ts.isCallExpression(e)) return walkCall(e, anchor, ctx, how);
    const out: Item[] = [];
    ts.forEachChild(e, (child) => {
      if (ts.isExpression(child)) out.push(...walkExpr(child, anchor, ctx));
      else if (ts.isTemplateSpan(child) || ts.isSpreadAssignment(child) || ts.isPropertyAssignment(child) || ts.isShorthandPropertyAssignment(child)) {
        ts.forEachChild(child, (cc) => { if (ts.isExpression(cc)) out.push(...walkExpr(cc, anchor, ctx)); });
      }
    });
    return out;
  }

  /**
   * A value whose work is waited for without `await call()`: the subject of `for await`, of
   * `yield*`, or a promise held in a variable. A call is walked as awaited. A value that comes
   * from a module the analyser does not read is unknown: its work may be steps.
   */
  function consumed(e: ts.Expression, anchor: ts.Node, ctx: Ctx): Item[] {
    const got = walkExpr(e, anchor, ctx, true);
    const x = unwrapExpr(e);
    if (got.length > 0 || ts.isCallExpression(x) || !ctx.wf.honest) return got;
    const c = ts.isIdentifier(x) || ts.isPropertyAccessExpression(x) ? chainOf(x, ctx.scope) : null;
    if (!c || c.root.t !== "ext" || c.root.module === null || isTemporalModule(c.root.module)) return got;
    const name = ts.isPropertyAccessExpression(x) ? x.name.text : ts.isIdentifier(x) ? x.text : "value";
    return [unknownItem(cap(words(name)), `not followed: comes from "${c.root.module}"`, `the workflow waits on "${clip(text(x), 40)}", which comes from "${c.root.module}"; the analyser does not read that module, and the work may run steps. Name it or ignore it with an adapter rule (docs/adapters.md).`, x, anchor, ctx)];
  }

  /** Steps started without `await` and held in a variable, lifted out of where they were started. */
  function takePending(name: string, ctx: Ctx, bare = false): Item[] | null {
    for (let c: Scope | undefined = ctx.scope; c; c = c.parent) {
      const p = c.pending?.get(name);
      if (!p) continue;
      c.pending!.delete(name);
      const at = p.items.map((x) => p.list.indexOf(x));
      if (at.some((i) => i < 0)) return null;
      // `const work = step(); ..more steps..; await work`: it ran beside those steps. It stays where it started, in the background.
      if (bare && draftsOf(p.list.slice(Math.max(...at) + 1)).length > 0) return [];
      for (const x of p.items) p.list.splice(p.list.indexOf(x), 1);
      return p.items.flatMap((x) => (x.t === "group" && x.aside ? x.body.items : [x]));
    }
    return null;
  }

  /** Function-valued properties of an object handed to a call (`tool({ execute })`): each is a callback the callee may run. */
  function handedOver(a: ts.Expression, anchor: ts.Node, ctx: Ctx): Item[] {
    const u = unwrapExpr(a);
    if (!ts.isObjectLiteralExpression(u)) return [];
    const out: Item[] = [];
    for (const p of u.properties) {
      if (!p.name || !ts.isIdentifier(p.name)) continue;
      const f = ts.isMethodDeclaration(p) ? p : ts.isPropertyAssignment(p) ? unwrapExpr(p.initializer) : ts.isShorthandPropertyAssignment(p) ? lookupFn(p.name.text, ctx.scope)?.fn : undefined;
      if (!f || !(ts.isMethodDeclaration(f) || ts.isArrowFunction(f) || ts.isFunctionExpression(f) || ts.isFunctionDeclaration(f)) || ctx.inline.has(f)) continue;
      const ref = ts.isShorthandPropertyAssignment(p) ? lookupFn(p.name.text, ctx.scope)! : { fn: f, scope: ctx.scope, name: p.name.text };
      const body = bodySeq(ref, { ...ctx, inline: new Set([...ctx.inline, f]) }, true);
      if (body.items.length > 0) out.push({ t: "group", c: { kind: "group", subtype: "callback", label: `When ${words(p.name.text)} is called`, detail: "a callback handed over: runs if and when the callee calls it", loc: locOf(p), fixedLabel: true }, body: { items: body.items, ends: false }, handed: true });
    }
    return out;
  }

  function triggerWait(id: ts.Identifier, anchor: ts.Node, ctx: Ctx): Item | null {
    const c = chainOf(id, ctx.scope);
    if (!c || c.root.t !== "trigger" || c.segs.length !== 0) return null;
    const node: Draft = { kind: "wait", key: "wait", subtype: "trigger", label: `Wait for ${words(id.text)}`, labelSource: "derived", detail: "a Trigger resolved elsewhere in the workflow", loc: locOf(anchor), callee: "trigger" };
    return sited({ t: "node", node }, id, ctx);
  }

  /**
   * A callback as the function it runs: written inline, or a helper handed over by name
   * (`xs.map(worker)`). A helper by name is inlined like a helper that is called.
   */
  function callbackSeq(e: ts.Expression | undefined, ctx: Ctx): Seq | null {
    if (!e) return null;
    const u = unwrapExpr(e);
    if (ts.isArrowFunction(u) || ts.isFunctionExpression(u)) return bodySeq({ fn: u, scope: ctx.scope, name: "" }, ctx, true);
    if (ts.isIdentifier(u)) {
      const h = lookupFn(u.text, ctx.scope);
      if (!h || ctx.inline.has(h.fn)) return null;
      inlined.add(h.fn);
      const via = [...ctx.via, { file: fileOf(u), pos: u.getStart(), end: u.getEnd(), fnPos: h.fn.getStart(), ref: true }];
      return bodySeq(h, { ...ctx, inline: new Set([...ctx.inline, h.fn]), via, depth: ctx.depth + 1 }, true);
    }
    return null;
  }

  function unknownItem(label: string, detail: string, message: string, call: ts.Node, anchor: ts.Node, ctx: Ctx): Item {
    const node: Draft = { kind: "unknown", key: "unknown", label, labelSource: "derived", detail: clip(detail, 90), unknown: { code: "opaque-call", message }, loc: locOf(anchor), callee: `opaque:${call.pos}` };
    return sited({ t: "node", node }, call, ctx);
  }

  /**
   * A call the walk cannot follow, when its result is awaited: it may hold steps, and nothing
   * proves it does not. Drawn as unknown. Built-ins, globals and plain synchronous calls are not.
   */
  function opaqueItem(call: ts.CallExpression, chain: Chain | null, anchor: ts.Node, ctx: Ctx, how: boolean | "ret", hasCb: boolean): Item | null {
    if (!how || !ctx.wf.honest || !chain) return null;
    const callee = unwrapExpr(call.expression);
    const r = chain.root;
    const mname = ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
    let why: string | null = null;
    if (r.t === "local") {
      if (ts.isIdentifier(callee)) { why = `"${callee.text}" is a function passed in or chosen at run time`; if (r.param && !ctx.inHelper) ctx.wf.higherOrder = true; }
      else if (ts.isElementAccessExpression(callee)) why = `the function is taken from "${clip(text(callee.expression), 30)}" at run time`;
      else if (mname && !BUILTIN_METHODS.has(mname) && r.param && chain.segs.length >= 1 && ctx.inHelper && how === true) why = `"${clip(text(callee), 40)}" is a method of a value passed in`;
    } else if (r.t === "ext" && r.module !== null && !isTemporalModule(r.module) && (how === true || (how === "ret" && !!ctx.promised)) && !hasCb && !(mname && /^(then|catch|finally)$/.test(mname))) why = `it is imported from "${r.module}", which the analyser does not read`;
    else if (r.t === "unresolved") why = `the import "${r.spec}" could not be resolved`;
    else if (r.t === "instance" || r.t === "class") why = hasCb || (mname && BUILTIN_METHODS.has(mname)) ? null : `"${clip(text(callee), 40)}" is a class member that could not be followed`;
    else if (r.t === "fn" && chain.segs.length > 0 && how === true && !(mname && BUILTIN_METHODS.has(mname))) why = `it is called on what "${r.ref.name}" returns, which could not be followed`;
    if (!why) return null;
    const name = mname ?? (ts.isIdentifier(callee) ? callee.text : "call");
    const adapters = r.t === "ext" ? " Name it or ignore it with an adapter rule (docs/adapters.md)." : "";
    return unknownItem(cap(words(name)), `not followed: ${why}`, `this call is awaited and may run steps, but ${why}.${adapters}`, call, anchor, ctx);
  }

  /** A guarded part and what runs when it fails: an arm on a single step, a try region with a lane otherwise. */
  function errorPath(body: Seq, c: Seq, onStop: boolean, tryLoc: Loc, catchLoc: Loc, catchText: string, tail: Seq): Item[] {
    const single = body.items.length === 1 && body.items[0]!.t === "node" && !onStop;
    if (single) {
      return [makeBranch((body.items[0] as { node: Draft }).node, [
        { id: "ok", label: "ok", seq: tail, key: "" },
        { id: "error", label: "on error", seq: c, key: catchText },
      ])];
    }
    if (body.items.length === 0) {
      // Nothing the analyser can see is guarded, but the catch still runs only on failure.
      const d: Draft = { kind: "decision", key: "decision", subtype: "try", label: onStop ? "Cancelled?" : "Failed?", labelSource: "derived", detail: "the guarded code holds no step the analyser can see", loc: tryLoc };
      return [makeBranch(d, [
        { id: "ok", label: "no", seq: tail, key: "" },
        { id: "error", label: onStop ? "if cancelled" : "on error", seq: c, key: catchText },
      ])];
    }
    return [{
      t: "try",
      c: { kind: "try", label: onStop ? "Handled if cancelled" : "Compensated on failure", detail: "the steps the catch block guards", loc: tryLoc },
      body: { ...tail, items: [...body.items, ...tail.items] },
      lane: {
        c: { kind: "compensation", subtype: onStop ? "on-cancel" : "on-error", label: onStop ? "If the run is cancelled" : "If a step fails", detail: onStop ? "compensation, runs even when cancelled" : "the catch block", loc: catchLoc },
        body: c,
      },
    }];
  }

  const CLIENT_START = new Set(["start", "execute", "signalWithStart", "executeUpdateWithStart", "startUpdateWithStart"]);
  /** Steps pushed into a list without `await` (`pending.push(executeChild(..))`), by the list's binding. */
  const pushed = new Map<Binding, Item[]>();
  function innermostLoop(items: Item[], target: Item): Extract<Item, { t: "group" }> | null {
    const within = (q: Seq): Extract<Item, { t: "group" }> | null | true => {
      for (const it of q.items) {
        if (it === target) return true;
        const subs: Seq[] = it.t === "branch" ? it.arms.map((a) => a.seq) : it.t === "fork" ? it.arms : it.t === "group" || it.t === "frame" ? [it.body] : it.t === "try" || it.t === "fin" ? [it.body, it.lane.body] : [];
        for (const sub of subs) {
          const r = within(sub);
          if (r === true) return it.t === "group" && it.c.kind === "loop" ? it : true;
          if (r) return r;
        }
      }
      return null;
    };
    const r = within({ items, ends: false });
    return r === true ? null : r;
  }
  /** Steps started without `await` and not joined where they start: a frame that says so. What follows does not wait for it. */
  function aside(items: Item[], at: ts.Node): Extract<Item, { t: "group" }> {
    return { t: "group", aside: true, c: { kind: "group", subtype: "background", label: "In the background", detail: "started without await; the steps after it do not wait for it", loc: locOf(at), fixedLabel: true }, body: { items, ends: false } };
  }
  function asParallel(it: Extract<Item, { t: "group" }>, race: boolean): void {
    if (it.c.kind !== "loop") return;
    it.c.kind = race ? "race" : "parallel";
    it.c.subtype = "each";
    it.c.label = `${it.c.label}, ${race ? "first to finish" : "in parallel"}`;
    delete it.infinite;
  }

  function walkCall(call: ts.CallExpression, anchor: ts.Node, ctx: Ctx, how: boolean | "ret" = false): Item[] {
    const callee = call.expression;
    const chain = chainOf(callee, ctx.scope);

    if (isT(chain, "setHandler", "setDefaultSignalHandler", "setDefaultUpdateHandler", "setDefaultQueryHandler")) {
      if (isT(chain, "setHandler")) registerHandler(call, ctx, true);
      else if (!ctx.wf.handlerNodes.has(call)) {
        ctx.wf.handlerNodes.add(call);
        const kind = pathOf(chain!)[0]!.replace(/^setDefault|Handler$/g, "").toLowerCase() as MessageKind;
        ctx.wf.handlers.push({ kind, name: "*", loc: locOf(call), node: call });
      }
      return [];
    }
    const spec = specOf(call, ctx);
    if (spec?.t === "quiet") return [];

    // Closures put aside in a list: drawn where the list is run. Until that is found, an unknown says so.
    if (recordDeferred(call, ctx)) {
      const b = lookup((unwrapExpr((callee as ts.PropertyAccessExpression).expression) as ts.Identifier).text, ctx.scope)!;
      const list = deferredOf(b);
      const fresh = list.filter((d) => !d.used && d.note === undefined && fnHasStep({ fn: d.fn, scope: d.scope, name: "" }, ctx));
      if (fresh.length === 0 || list.some((d) => d.note)) { for (const d of fresh) d.note = null; return []; }
      const it = unknownItem("Steps kept for later", `closures added to ${text((callee as ts.PropertyAccessExpression).expression)}: where they run was not found`, "steps are put in a list of closures and run from it later; the analyser did not find where", call, anchor, ctx);
      for (const d of fresh) d.note = (it as { node: Draft }).node;
      return [it];
    }
    if (chain?.root.t === "deferred") {
      const seg = chain.segs[0]?.name ?? null;
      const picked = chain.root.list.filter((d) => d.prop === seg);
      const each: Item[][] = [];
      for (const d of picked.length > 0 ? picked : chain.root.list) {
        d.used = true;
        for (const x of chain.root.list) if (x.note) x.note.dead = true;
        if (ctx.inline.has(d.fn)) continue;
        const got = bodySeq({ fn: d.fn, scope: d.scope, name: "" }, { ...ctx, inline: new Set([...ctx.inline, d.fn]) }, true).items;
        if (got.length > 0) each.push(got);
      }
      if (each.length < 2) return each[0] ?? [];
      // Several closures were put in the list as the workflow went. Which of them run here, and in what order, depends on
      // how far it got and how the list is filled and read: no order is drawn between them.
      return [{ t: "fork", c: { kind: "group", subtype: "registered", label: "Those registered so far", detail: "closures put in a list earlier; only the ones added before this point run, in the order the list gives them, which is not drawn", loc: locOf(anchor), fixedLabel: true }, arms: each.map((items) => ({ items, ends: false })) }];
    }

    // Promise.all / allSettled / race / any
    const promise = chain && chain.root.t === "ext" && chain.root.module === null && /^Promise\.(all|allSettled|race|any)$/.test(pathOf(chain).join(".")) ? pathOf(chain)[1]! : null;
    if (promise && call.arguments[0]) {
      let arg = unwrapExpr(call.arguments[0]);
      const race = promise === "race" || promise === "any";
      if (ts.isIdentifier(arg)) {
        // `const pending = xs.map(async ..); await Promise.all(pending)`: the loop drawn where it started is this parallel region.
        const started = takePending(arg.text, ctx);
        if (started) { for (const it of started) if (it.t === "group") asParallel(it, race); return started; }
        // `pending.push(step())` in a loop, joined here: that loop runs its steps side by side.
        const b = lookup(arg.text, ctx.scope);
        const steps = b ? pushed.get(b) : undefined;
        if (steps && steps.length > 0 && ctx.prior) {
          const loose: Item[] = [];
          for (const x of steps) {
            const loop = innermostLoop(ctx.prior, x);
            if (loop) asParallel(loop, race);
            else if (ctx.prior.includes(x)) { ctx.prior.splice(ctx.prior.indexOf(x), 1); loose.push(x); }
          }
          pushed.delete(b!);
          if (loose.length > 1) return [{ t: "fork", c: { kind: race ? "race" : "parallel", label: race ? "First to finish" : "In parallel", detail: `${loose.length} branches`, loc: locOf(anchor) }, arms: loose.map((x) => ({ items: [x], ends: false })) }];
          return loose;
        }
        // `const workers = Array.from(..); await Promise.all(workers)`: read through the name.
        const c = lookupConst(arg.text, ctx.scope); if (c) arg = unwrapExpr(c);
      }
      // A worker pool: `Array.from({ length: N }, worker)`, N copies of one function
      // draining a shared queue. One parallel region around the worker's steps.
      if (ts.isCallExpression(arg) && text(arg.expression) === "Array.from" && arg.arguments[1]) {
        const body = callbackSeq(arg.arguments[1], ctx);
        if (body && body.items.length > 0) {
          const len = prop(arg.arguments[0], "length");
          // The pool's size only when it is a number in the source; a computed size is not a label.
          const lenMs = len ? msOf(len, ctx.scope) : null;
          const n = lenMs !== null ? String(lenMs) : null;
          return [{ t: "group", c: { kind: "parallel", subtype: "pool", label: n ? `${cap(n)} at a time, in parallel` : "A pool of workers, in parallel", detail: "worker pool", loc: locOf(anchor) }, body }];
        }
      }
      if (ts.isArrayLiteralExpression(arg)) {
        const arms = arg.elements.map((el) => {
          const id = ts.isIdentifier(unwrapExpr(el)) ? unwrapExpr(el) as ts.Identifier : null;
          const t = id ? triggerWait(id, anchor, ctx) : null;
          // A promise started earlier and held in a variable is this branch.
          const started = id && !t ? takePending(id.text, ctx) : null;
          return { items: t ? [t] : started ?? walkExpr(el, anchor, ctx, true), ends: false } as Seq;
        }).filter((s) => s.items.length > 0);
        if (arms.length <= 1) return arms[0]?.items ?? [];
        return [{ t: "fork", c: { kind: race ? "race" : "parallel", label: race ? "First to finish" : "In parallel", detail: `${arms.length} branches`, loc: locOf(anchor) }, arms }];
      }
      if (ts.isCallExpression(arg) && ts.isPropertyAccessExpression(arg.expression) && arg.expression.name.text === "map" && arg.arguments[0]) {
        const fn = unwrapExpr(arg.arguments[0]);
        const body = callbackSeq(arg.arguments[0], { ...ctx, promised: true }) ?? { items: [], ends: false };
        if (body.items.length === 0) return [];
        const coll = nameOf(arg.expression.expression, ctx.scope);
        // A map whose whole body is one child-result wait is one node.
        if (body.items.length === 1 && body.items[0]!.t === "node" && body.items[0]!.node.callee === "result") {
          const n = (body.items[0] as { node: Draft }).node;
          return [{ t: "node", node: { ...n, label: race ? "Wait for first child" : "Wait for every child", detail: `all of ${coll}`, loc: locOf(anchor) } }];
        }
        const param = ts.isIdentifier(fn) ? lookupFn(fn.text, ctx.scope)?.fn.parameters[0] : (fn as ts.ArrowFunction).parameters?.[0];
        const pn = param && ts.isIdentifier(param.name) ? words(param.name.text) : "item";
        return [{ t: "group", c: { kind: race ? "race" : "parallel", subtype: "each", label: `For each ${pn}, ${race ? "first to finish" : "in parallel"}`, detail: coll, loc: locOf(anchor) }, body }];
      }
    }

    // CancellationScope.*(fn): a region around its body.
    const scopeKind = chain && isT(chain, "CancellationScope.nonCancellable", "CancellationScope.cancellable", "CancellationScope.withTimeout", "CancellationScope.run") ? pathOf(chain)[1]! : null;
    if (scopeKind) {
      const fn = call.arguments[call.arguments.length - 1];
      const body = callbackSeq(fn, ctx);
      if (!body || body.items.length === 0) return [];
      const ctorOpts = chain!.segs[0]?.args?.[0];
      const cancellable = prop(ctorOpts, "cancellable");
      const timeout = scopeKind === "withTimeout" ? durationOf(call.arguments[0], ctx.scope) : ctorOpts ? durationOf(prop(ctorOpts, "timeout"), ctx.scope) : null;
      const shielded = scopeKind === "nonCancellable" || (cancellable !== undefined && cancellable.kind === ts.SyntaxKind.FalseKeyword);
      const c: RDraft = shielded
        ? { kind: "scope", subtype: "non-cancellable", label: "Runs even if cancelled", detail: "non-cancellable scope", loc: locOf(anchor) }
        : timeout || scopeKind === "withTimeout"
          ? { kind: "scope", subtype: "with-timeout", label: `Within ${(timeout ?? "a time limit").replace(/^up to /, "")}`, detail: "cancelled when the time is up", loc: locOf(anchor) }
          : { kind: "scope", subtype: "cancellable", label: "Cancellable scope", detail: "can be cancelled on its own", loc: locOf(anchor) };
      return [{ t: "group", c, body: { items: body.items, ends: false } }];
    }

    // xs.forEach / map over a callback: a loop.
    if (ts.isPropertyAccessExpression(callee) && ["forEach", "map", "flatMap", "filter"].includes(callee.name.text) && call.arguments[0] && spec === null) {
      const fn = unwrapExpr(call.arguments[0]);
      if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
        const list = listOf(callee.expression, ctx.scope);
        const body = bodySeq({ fn, scope: ctx.scope, name: "" }, ctx, true, list.length > 0 ? { args: [], scope: ctx.scope, first: list } : undefined);
        if (body.items.length > 0) {
          const param = fn.parameters[0];
          const pn = param && ts.isIdentifier(param.name) ? words(param.name.text) : "item";
          return [...walkExpr(callee.expression, anchor, ctx), { t: "group", c: { kind: "loop", subtype: "for-each", label: `For each ${pn}`, detail: nameOf(callee.expression, ctx.scope), loc: locOf(anchor) }, body }];
        }
      }
    }

    // An adapter's loop over a callback (`forEach(set, fn, opts)`).
    if (spec?.t === "each") {
      const body = callbackSeq(spec.body, ctx) ?? { items: [], ends: false };
      return [{ t: "group", c: { ...spec.region, loc: locOf(anchor) }, body: { items: body.items, ends: false } }];
    }

    const helper = chain && chain.root.t === "fn" && chain.segs.length === 0 ? chain.root.ref : undefined;
    const mname = ts.isPropertyAccessExpression(callee) ? callee.name.text : null;

    // A helper: inline its steps. Its parameters stand for this call's arguments, so a
    // callback or an activity handed in is followed where the helper calls it.
    if (helper && !(helper.outer ?? ctx.inline).has(helper.fn) && spec === null && ctx.depth < maxDepth && (ctx.wf.inlines ?? 0) < MAX_INLINES) {
      ctx.wf.inlines = (ctx.wf.inlines ?? 0) + 1;
      inlined.add(helper.fn);
      const out: Item[] = [];
      const pend = new Map<number, { list: Item[]; items: Item[] }>();
      call.arguments.forEach((a, i) => {
        const got = walkExpr(a, anchor, ctx);
        out.push(...got);
        if (got.length > 0 && !ts.isAwaitExpression(skipParens(a))) pend.set(i, { list: out, items: got });
      });
      const via = [...ctx.via, { file: fileOf(call), pos: call.getStart(), end: call.getEnd(), fnPos: helper.fn.getStart() }];
      // A callback runs in the context it was written in: calling the wrapper again from inside it is not recursion.
      const inner = bodySeq(helper, { ...ctx, inline: new Set([...(helper.outer ?? ctx.inline), helper.fn]), via, depth: helper.outer ? ctx.depth : ctx.depth + 1, inCatch: false, promised: helper.outer ? ctx.promised : false }, true, { args: call.arguments, scope: ctx.scope, pend, inline: ctx.inline });
      // Several steps from one helper are one named group where it was called, so two
      // calls of it (reserve, restore) read as two things. The name is the helper's; a
      // comment at the call site replaces it (walkStmt). One step needs no frame.
      if (flat(inner.items).length > 1 && helper.name) out.push({ t: "group", c: { kind: "group", label: cap(words(helper.name)), detail: "", loc: locOf(anchor) }, body: { items: inner.items, ends: false } });
      else {
        // A helper that is one loop or one parallel region: the frame carries the helper's name, so two calls of different helpers do not look the same.
        const only = inner.items.length === 1 ? inner.items[0]! : null;
        if (only && (only.t === "group" || only.t === "fork") && helper.name && !only.c.fixedLabel && (only.c.kind === "loop" || only.c.kind === "parallel" || only.c.kind === "race") && !only.c.label.includes(": ")) only.c.label = `${cap(words(helper.name))}: ${only.c.label.charAt(0).toLowerCase()}${only.c.label.slice(1)}`;
        out.push(...inner.items);
      }
      return out;
    }

    // Arguments first (evaluation order), then the call itself.
    const argItems: Item[] = [];
    for (const a of call.arguments) argItems.push(...walkExpr(a, anchor, ctx));
    if (spec?.t === "step") {
      const node = draftOf(spec, anchor);
      const item = sited({ t: "node", node, ...(spec.terminal ? { terminal: true } : {}) }, call, ctx);
      return [...argItems.filter((i) => i.t !== "node" || i.node.callee !== node.callee), item];
    }

    // `expectOk(await step(..), "Label")`: a wrapper's string argument labels the step it wraps.
    if (spec?.t === "wrapper") {
      const l = call.arguments[spec.rule.labelArg];
      const label = l ? staticString(l, ctx.scope) : null;
      const last = argItems[argItems.length - 1];
      if (label && last && last.t === "node" && (spec.rule.accept?.(label, { name: last.node.name, callee: last.node.callee }) ?? label.trim().length > 0)) {
        last.node.label = clip(label, 80);
        last.node.labelSource = "adapter";
        last.node.explicit = true;
      }
      return argItems;
    }

    if (helper && !ctx.inline.has(helper.fn)) {
      if (!fnHasStep(helper, ctx)) return argItems;
      const over = ctx.depth < maxDepth;
      const node: Draft = { kind: "unknown", key: "unknown", label: cap(words(helper.name)), labelSource: "derived", detail: over ? `more than ${MAX_INLINES} helper calls` : `helper calls nested deeper than ${maxDepth}`, unknown: { code: "depth-limit", message: over ? `at most ${MAX_INLINES} helper calls are followed in one workflow; this one is past that` : `helper calls are followed ${maxDepth} levels deep; this one is deeper` }, loc: locOf(anchor), callee: `helper:${helper.name}` };
      return [...argItems, sited({ t: "node", node }, call, ctx)];
    }
    // Recursion: the helper (or the workflow) calling itself. Its steps are already drawn
    // once; the call is a marker, never expanded.
    if (helper && ctx.inline.has(helper.fn)) {
      if (!fnHasStep(helper, ctx)) return argItems;
      const last = ctx.via[ctx.via.length - 1];
      const direct = !!last && last.fnPos === helper.fn.getStart() && last.file === fileOf(helper.fn);
      const node: Draft = {
        kind: "marker", key: "marker", subtype: "repeat", label: `Repeats ${words(helper.name)}`, labelSource: "derived",
        detail: direct ? "calls itself: the same steps run again" : "calls back into it: later rounds are not placed on the diagram",
        loc: locOf(anchor), callee: `repeat:${helper.name}`,
      };
      return [...argItems, sited({ t: "node", node }, call, ctx)];
    }

    // `(async () => { .. })()`: an immediately-invoked body is inline code.
    const iife = unwrapExpr(callee);
    if (ts.isArrowFunction(iife) || ts.isFunctionExpression(iife)) return [...argItems, ...bodySeq({ fn: iife, scope: ctx.scope, name: "" }, ctx, true).items];

    // `client.workflow.start(orderWorkflow, ..)`: client code that starts a workflow by reference. Not a call of it.
    const arg0 = call.arguments[0] ? unwrapExpr(call.arguments[0]) : undefined;
    if (mname && CLIENT_START.has(mname) && arg0 && ts.isIdentifier(arg0)) {
      const f = lookupFn(arg0.text, ctx.scope);
      // Only when the receiver can be a Temporal client: it comes from the client package, or this file imports one. A local wrapper named the same is followed like any other call.
      const fromClient = !!chain && chain.root.t === "ext" && chain.root.module !== null && /^@temporalio\/(client|testing)(\/|$)/.test(chain.root.module);
      if (f && (fromClient || ctx.scope.file.client) && f.scope === f.scope.file.scope && [...f.scope.file.exports.values()].some((x) => "local" in x && x.local === f.name)) return argItems;
    }

    // `pending.push(step())`: started, joined later (see Promise.all above).
    if (mname === "push" && argItems.length > 0 && ts.isIdentifier(unwrapExpr((callee as ts.PropertyAccessExpression).expression)) && !call.arguments.some((a) => ts.isAwaitExpression(skipParens(a)))) {
      const b = lookup((unwrapExpr((callee as ts.PropertyAccessExpression).expression) as ts.Identifier).text, ctx.scope);
      if (b) pushed.set(b, [...(pushed.get(b) ?? []), ...argItems]);
      return argItems;
    }

    // `step().catch(async () => cleanup())`: the callback runs only on failure. `.finally(cb)`: always.
    if ((mname === "catch" || mname === "finally") && call.arguments[0]) {
      const base = walkExpr((callee as ts.PropertyAccessExpression).expression, anchor, ctx, true);
      const cb = callbackSeq(call.arguments[0], ctx);
      if (!cb || cb.items.length === 0) return base;
      if (mname === "finally") return [...base, finallyGroup(cb.items, locOf(call.arguments[0]))];
      const none: Seq = { items: [], ends: false };
      return errorPath({ items: base, ends: false }, cb, false, locOf(anchor), locOf(call.arguments[0]), text(call.arguments[0]), none);
    }

    // Anything else: the callee chain may hold a step (`x.then(..)`), callbacks run.
    const calleeItems = ts.isPropertyAccessExpression(callee) ? walkExpr(callee.expression, anchor, ctx, mname === "then" ? true : false) : [];
    const cbItems: Item[] = [];
    for (const a of call.arguments) {
      const cb = callbackSeq(a, ctx);
      if (cb) cbItems.push(...cb.items);
      cbItems.push(...handedOver(a, anchor, ctx));
    }
    const lost = opaqueItem(call, chain, anchor, ctx, how, cbItems.length > 0);
    // A callback handed to something the analyser cannot see into: its steps are drawn, inside a frame that names the wrapper.
    const outside = !!chain && ((chain.root.t === "ext" && chain.root.module !== null && !isTemporalModule(chain.root.module)) || chain.root.t === "unresolved" || chain.root.t === "instance" || (chain.root.t === "local" && (ts.isIdentifier(unwrapExpr(callee)) || (!!mname && !BUILTIN_METHODS.has(mname)))));
    if (cbItems.length > 0 && outside && ctx.wf.honest && !(cbItems.length === 1 && cbItems[0]!.t === "group" && cbItems[0]!.c.subtype === "callback")) {
      const name = mname ?? (ts.isIdentifier(unwrapExpr(callee)) ? (unwrapExpr(callee) as ts.Identifier).text : "wrapper");
      const frame: Item = { t: "group", c: { kind: "group", subtype: "callback", label: cap(words(name)), detail: `a callback passed to ${clip(text(callee), 40)}, which the analyser cannot see into`, loc: locOf(anchor) }, body: { items: cbItems, ends: false } };
      return [...calleeItems, ...argItems, frame, ...(lost ? [lost] : [])];
    }
    return [...calleeItems, ...argItems, ...cbItems, ...(lost ? [lost] : [])];
  }

  function finallyGroup(items: Item[], loc: Loc): Item {
    return { t: "group", c: { kind: "group", subtype: "finally", label: "Always, also on failure", detail: "a finally block: runs whether the steps before it succeed or fail", loc, fixedLabel: true }, body: { items, ends: false } };
  }

  /** Does a helper hold a step anywhere below it? Used only at the depth limit. */
  // Does this function reach a step, itself or through the helpers it calls? Asked where a
  // helper is not followed, so one that only calls other helpers is still marked.
  /** Every node drawn for these items, however nested. */
  function draftsOf(items: Item[], out: Draft[] = []): Draft[] {
    for (const it of items) {
      if (it.t === "node") out.push(it.node);
      else if (it.t === "branch") { out.push(it.node); for (const a of it.arms) draftsOf(a.seq.items, out); }
      else if (it.t === "fork") for (const a of it.arms) draftsOf(a.items, out);
      else if (it.t === "group" || it.t === "frame") draftsOf(it.body.items, out);
      else { draftsOf(it.body.items, out); draftsOf(it.lane.body.items, out); }
    }
    return out;
  }
  /** `await x`, also under parentheses, `as T`, `!` and `satisfies T`. */
  function awaitedExpr(e: ts.Expression): boolean {
    while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e)) e = e.expression;
    return ts.isAwaitExpression(e);
  }
  /** Does this call hand back a promise of the steps it starts? A step, an async function, a scope's `run`, or anything `.then` is called on. */
  function startsPromise(call: ts.CallExpression, ctx: Ctx): boolean {
    const s = specOf(call, ctx);
    if (s?.t === "step") return true;
    const callee = call.expression;
    if (ts.isPropertyAccessExpression(callee)) {
      const inner = unwrapExpr(callee.expression);
      if (/^(then|catch|finally)$/.test(callee.name.text)) return ts.isCallExpression(inner);
      if (/^(run|cancellable|nonCancellable|withTimeout)$/.test(callee.name.text)) return true;
    }
    const ch = chainOf(callee, ctx.scope);
    const fn = ch && ch.root.t === "fn" && ch.segs.length === 0 ? ch.root.ref.fn : null;
    if (!fn || !fn.body) return false;
    if (fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) return true;
    // Not async: it hands back a promise only if it returns one it started.
    const r = ts.isBlock(fn.body) ? fn.body.statements.find((x): x is ts.ReturnStatement => ts.isReturnStatement(x) && !!x.expression)?.expression : fn.body;
    const rx = r ? unwrapExpr(r) : null;
    return !!rx && ts.isCallExpression(rx) && startsPromise(rx, { ...ctx, scope: newScope(ch!.root.t === "fn" ? ch!.root.ref.scope : ctx.scope) });
  }
  /** Real steps (not markers, ends or unknown notes) that can run on their own once started. */
  function backgroundable(items: Item[]): boolean {
    const ls = draftsOf(items);
    return ls.length > 0 && !items.some((x) => x.t === "node" && x.terminal) && ls.every((n) => n.kind !== "end" && n.kind !== "marker" && n.labelSource !== "adapter") && ls.some((n) => n.kind !== "unknown");
  }
  function fnHasStep(h: FnRef, ctx: Ctx, seen = new Set<ts.Node>()): boolean {
    if (seen.has(h.fn)) return false;
    seen.add(h.fn);
    let found = false;
    const scope = newScope(h.scope);
    const visit = (x: ts.Node) => {
      if (found) return;
      if (ts.isCallExpression(x)) {
        const s = specOf(x, { ...ctx, scope });
        if (s && s.t !== "quiet" && s.t !== "wrapper") { found = true; return; }
        const ch = s ? null : chainOf(x.expression, scope);
        if (ch && ch.root.t === "fn" && ch.segs.length === 0 && fnHasStep(ch.root.ref, ctx, seen)) { found = true; return; }
      }
      ts.forEachChild(x, visit);
    };
    if (h.fn.body) visit(h.fn.body);
    return found;
  }

  function bodySeq(ref: FnRef, ctx: Ctx, helper: boolean, call?: CallSite): Seq {
    const fn = ref.fn;
    const scope = newScope(ref.scope);
    if (ref.cls) scope.cls = { decl: ref.cls, scope: ref.scope };
    const bound = bindParams(fn, scope, call);
    const c: Ctx = { ...ctx, scope, inHelper: helper || ctx.inHelper, inSwitch: false, ...(bound ? { nocache: true } : {}) };
    if (!fn.body) return { items: [], ends: false };
    if (ts.isBlock(fn.body)) {
      const s = walkBlock(fn.body.statements, c);
      if (!helper) return s;
      // A helper's return ends the helper, not the run: a `return` inside it leaves the frame.
      const items = trimSoft(s.items, "fn");
      return { items: leaves(items, "fn") ? [{ t: "frame", body: { items, ends: false } }] : items, ends: s.endsBy === "throw" };
    }
    return { items: walkExpr(fn.body as ts.Expression, fn.body, c, "ret"), ends: false };
  }
  /** A decision at the end of a function (or switch case) whose arms hold nothing and only leave it decides nothing. */
  function trimSoft(items: Item[], soft: "fn" | "switch"): Item[] {
    const empty = (it: Item) => it.t === "branch" && it.node.kind === "decision" && it.arms.every((a) => a.seq.items.length === 0 && (!a.seq.ends || a.seq.soft === soft));
    while (items.length > 0 && empty(items[items.length - 1]!)) items.pop();
    return items;
  }
  /** Does any path in these items leave the enclosing function (or switch) early? */
  function leaves(items: Item[], soft: "fn" | "switch"): boolean {
    const inSeq = (q: Seq): boolean => q.soft === soft || leaves(q.items, soft);
    return items.some((it) => it.t === "branch" ? !(soft === "switch" && it.sw) && it.arms.some((a) => inSeq(a.seq))
      : it.t === "fork" ? it.arms.some(inSeq) : it.t === "group" ? inSeq(it.body) : it.t === "try" || it.t === "fin" ? inSeq(it.body) || inSeq(it.lane.body) : false);
  }
  /** The steps of an inlined body, looking through its frame. */
  const flat = (items: Item[]): Item[] => items.length === 1 && items[0]!.t === "frame" ? items[0]!.body.items : items;
  function bindLocal(name: ts.BindingName, scope: Scope, param = false): void {
    if (ts.isIdentifier(name)) { scope.b.set(name.text, param ? { k: "local", param: true } : { k: "local" }); return; }
    for (const el of name.elements) if (ts.isBindingElement(el)) bindLocal(el.name, scope, param);
  }

  // ── Statements ──
  function walkBlock(stmts: readonly ts.Statement[], ctx: Ctx): Seq {
    collectDecls(stmts, ctx.scope);
    const items: Item[] = [];
    for (let i = 0; i < stmts.length; i++) {
      const st = stmts[i]!;

      // `if (x === "a") {..} if (x === "b") {..}`: one switch on x.
      const run = switchRun(stmts, i);
      if (run) {
        items.push(...switchItems(run.disc, run.cases.map((c) => ({ label: c.label, stmts: c.body })), run.node, ctx, true));
        i += run.cases.length - 1;
        continue;
      }

      const r = walkStmt(st, ctx.prior === items ? ctx : { ...ctx, prior: items }, items);
      // A throw that comes after steps in its own block is not a guard: every run that gets here fails. It is drawn.
      if (r.ends && r.endsBy === "throw" && ts.isThrowStatement(st) && !ctx.inTry && draftsOf(items).length > 0) {
        const last = items[items.length - 1]!;
        if (!(last.t === "node" && (last.terminal || last.node.kind === "end"))) items.push(endNode("throw", locOf(st)));
      }
      if (r.ends) return { items: trimSkips(items), ends: true, endsBy: r.endsBy };
    }
    return { items: trimSkips(items), ends: false };
  }

  /** A `continue`/`break` guard with no step after it in its block decides nothing. */
  function trimSkips(items: Item[], breaks = false): Item[] {
    // A `break` is kept unless the loop has another way out: it may be the only exit (`while (true) { .. if (done) break; }`).
    const skipOnly = (it: Item) => it.t === "branch" && it.node.kind === "decision"
      && it.arms.every((a) => !a.seq.soft && a.seq.items.every((x) => x.t === "node" && x.node.kind === "end" && (x.node.label === "Skip" || (breaks && x.node.label === "Exit loop"))));
    while (items.length > 0 && skipOnly(items[items.length - 1]!)) items.pop();
    return items;
  }

  function stmtsOf(s: ts.Statement | undefined): readonly ts.Statement[] {
    if (!s) return [];
    return ts.isBlock(s) ? s.statements : [s];
  }

  function walkStmt(st: ts.Statement, ctx: Ctx, items: Item[]): { ends: boolean; endsBy?: Seq["endsBy"] } {
    const push = (xs: Item[]) => {
      if (xs.length === 1) {
        const l = commentLabel(st);
        const x = xs[0]!;
        if (l) {
          if (x.t === "node" && !x.node.explicit && !x.node.noComment && x.node.kind !== "end" && x.node.kind !== "unknown") {
            // A timer named by a comment keeps its duration on line two.
            if (x.node.kind === "timer" && /^Wait /.test(x.node.label)) x.node.detail = `${x.node.detail} · ${x.node.label.replace(/^Wait /, "")}`;
            x.node.label = l; x.node.labelSource = "comment";
          }
          // A comment names a decision only when it sits on the `if` or `switch` itself, not on a call whose helper happens to start with one.
          else if (x.t === "branch" && x.node.kind === "decision" && (ts.isIfStatement(st) || ts.isSwitchStatement(st))) { x.node.label = l; x.node.labelSource = "comment"; }
          // A comment names a loop or a parallel region but must not hide that it repeats or runs side by side.
          else if ((x.t === "group" || x.t === "fork") && !x.c.fixedLabel) {
            const word = x.c.kind === "loop" ? (x.c.subtype === "for-each" ? "For each" : "Repeat") : x.c.kind === "parallel" ? "In parallel" : x.c.kind === "race" ? "First to finish" : null;
            x.c.label = word && !l.toLowerCase().startsWith(word.toLowerCase()) ? `${word}: ${l}` : l;
          }
        }
      }
      items.push(...xs);
    };

    if (ts.isBlock(st)) {
      const s = walkBlock(st.statements, { ...ctx, scope: newScope(ctx.scope) });
      items.push(...s.items);
      return { ends: s.ends, endsBy: s.endsBy };
    }
    if (ts.isFunctionDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isEmptyStatement(st)) return { ends: false };
    if (ts.isLabeledStatement(st)) return walkStmt(st.statement, ctx, items);

    if (ts.isVariableStatement(st)) {
      const xs: Item[] = [];
      for (const d of st.declarationList.declarations) {
        if (!d.initializer) continue;
        const init = unwrapExpr(d.initializer);
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) continue;
        const got = walkExpr(d.initializer, st, ctx);
        // `const tool = define({ execute: async () => step() })`: built here, run later by whoever holds it. A side frame, not a step on the way.
        if (!awaitedExpr(d.initializer)) for (const g of got) if (g.t === "group" && g.handed) g.aside = true;
        xs.push(...got);
        const lastNode = got[got.length - 1];
        if (!ts.isIdentifier(d.name)) continue;
        if (lastNode && lastNode.t === "node") {
          ctx.scope.bound.set(d.name.text, lastNode.node);
          // `const late = !(await condition(..))`: the variable holds the opposite outcome.
          let neg = false;
          let x = skipParens(d.initializer);
          while (ts.isPrefixUnaryExpression(x) && x.operator === ts.SyntaxKind.ExclamationToken) { neg = !neg; x = skipParens(x.operand); }
          if (neg) (ctx.scope.negated ??= new Set()).add(d.name.text); else ctx.scope.negated?.delete(d.name.text);
        }
        // Started, not awaited: a later `await`, `Promise.all` or `Promise.race` on the name is where it joins.
        if (got.length > 0 && !awaitedExpr(d.initializer) && ts.isCallExpression(init)) {
          const bg = backgroundable(got) && startsPromise(init, ctx) ? [aside(xs.splice(xs.length - got.length), d)] : got;
          if (bg !== got) xs.push(...bg);
          (ctx.scope.pending ??= new Map()).set(d.name.text, { list: items, items: bg });
        }
        // A list of thunks nobody is seen to run.
        const thunks = deferredOf(ctx.scope.b.get(d.name.text));
        if (got.length === 0 && thunks.length > 0 && thunks[0]!.note === undefined && fnHasStep({ fn: thunks[0]!.fn, scope: thunks[0]!.scope, name: "" }, ctx)) {
          const it = unknownItem("Steps kept for later", `closures held in ${d.name.text}: where they run was not found`, "steps are wrapped in closures and run later; the analyser did not find where", d, st, ctx);
          thunks[0]!.note = (it as { node: Draft }).node;
          xs.push(it);
        }
      }
      push(xs);
      return { ends: false };
    }

    if (ts.isExpressionStatement(st)) {
      let got = walkExpr(st.expression, st, ctx);
      const ex = unwrapExpr(st.expression);
      if (!awaitedExpr(st.expression)) for (const g of got) if (g.t === "group" && g.handed) g.aside = true;
      // `notify(x);` or `void notify(x);` with no await: started, never waited for.
      const bare = ts.isVoidExpression(skipParens(st.expression)) ? unwrapExpr((skipParens(st.expression) as ts.VoidExpression).expression) : ex;
      if (ts.isCallExpression(bare) && !awaitedExpr(st.expression) && backgroundable(got) && !(ts.isPropertyAccessExpression(bare.expression) && bare.expression.name.text === "push") && startsPromise(bare, ctx)) got = [aside(got, st)];
      if (ts.isBinaryExpression(ex) && ex.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(ex.left)) {
        const ln = got[got.length - 1];
        if (ln && ln.t === "node") ctx.scope.bound.set(ex.left.text, ln.node);
      }
      push(got);
      const term = got.some((g) => g.t === "node" && g.terminal);
      return term ? { ends: true, endsBy: "return" } : { ends: false };
    }

    if (ts.isReturnStatement(st)) {
      const got = walkExpr(st.expression, st, ctx, "ret");
      push(got);
      return { ends: true, endsBy: "return" };
    }
    if (ts.isThrowStatement(st)) {
      push(walkExpr(st.expression, st, ctx));
      return { ends: true, endsBy: "throw" };
    }
    if (ts.isBreakStatement(st)) return { ends: true, endsBy: "break" };
    if (ts.isContinueStatement(st)) return { ends: true, endsBy: "continue" };

    if (ts.isIfStatement(st)) {
      push(ifItems(st, ctx, items));
      return { ends: false };
    }

    if (ts.isSwitchStatement(st)) {
      const cases: Array<{ label: string; stmts: readonly ts.Statement[] }> = [];
      let pending: string[] = [];
      let hasDefault = false;
      for (const cl of st.caseBlock.clauses) {
        const lbl = ts.isDefaultClause(cl) ? "else" : valueOf(cl.expression, ctx.scope);
        if (ts.isDefaultClause(cl)) hasDefault = true;
        pending.push(lbl);
        if (cl.statements.length === 0) continue;
        const body = cl.statements.filter((s, idx, all) => !(idx === all.length - 1 && ts.isBreakStatement(s)));
        cases.push({ label: pending.join(", "), stmts: body.length === 1 && ts.isBlock(body[0]!) ? body[0].statements.filter((s, idx, all) => !(idx === all.length - 1 && ts.isBreakStatement(s))) : body });
        pending = [];
      }
      if (!hasDefault) cases.push({ label: "else", stmts: [] });
      const d: Draft = { kind: "decision", key: "decision", subtype: "switch", label: `By ${nameOf(st.expression, ctx.scope)}`, labelSource: "derived", detail: `on ${clip(text(st.expression), 60)}`, loc: locOf(st) };
      push(switchItems(st.expression, cases, d, ctx, false));
      return { ends: false };
    }

    if (ts.isForOfStatement(st) || ts.isForInStatement(st) || ts.isForStatement(st) || ts.isWhileStatement(st) || ts.isDoStatement(st)) {
      const inner = newScope(ctx.scope);
      const bodyStmts = stmtsOf(st.statement);
      if ((ts.isForOfStatement(st) || ts.isForInStatement(st)) && ts.isVariableDeclarationList(st.initializer)) for (const d of st.initializer.declarations) bindLocal(d.name, inner);
      // `for (const undo of compensations) await undo()`: the loop variable is one of the closures put in that list.
      if (ts.isForOfStatement(st) && ts.isVariableDeclarationList(st.initializer)) {
        const list = listOf(st.expression, ctx.scope);
        const v = st.initializer.declarations[0]?.name;
        if (list.length > 0 && v && ts.isIdentifier(v)) inner.b.set(v.text, { k: "deferred", list });
      }
      // `for await (const x of run())` consumes what the call hands back, as `await run()` does.
      const pre = ts.isForOfStatement(st) && st.awaitModifier ? consumed(st.expression, st, ctx) : ts.isForOfStatement(st) || ts.isForInStatement(st) ? walkExpr(st.expression, st, ctx) : ts.isWhileStatement(st) || ts.isDoStatement(st) ? walkExpr(st.expression, st, ctx) : [];
      const body = walkBlock(bodyStmts, { ...ctx, scope: inner, inSwitch: false });
      const endless = ts.isForStatement(st) ? !st.condition : !ts.isForOfStatement(st) && !ts.isForInStatement(st) && st.expression.kind === ts.SyntaxKind.TrueKeyword;
      // A trailing `if (..) break` is kept: it is a way out of the loop before its rounds are done.
      if (!endless) trimSkips(body.items);
      if (body.items.length === 0) { push(pre); return { ends: false }; }
      let label = "Repeat";
      let detail = "";
      let subtype = "while";
      let infinite = false;
      if (ts.isForOfStatement(st) || ts.isForInStatement(st)) {
        subtype = "for-each";
        const decl = st.initializer;
        let v = "item";
        if (ts.isVariableDeclarationList(decl)) {
          const n = decl.declarations[0]?.name;
          if (n && ts.isIdentifier(n)) v = words(n.text);
          else if (n && ts.isObjectBindingPattern(n)) v = words(text(st.expression)).replace(/s$/, "");
          else if (n && ts.isArrayBindingPattern(n)) v = "entry";
        }
        const collE = unwrapExpr(st.expression);
        const fromRead = ts.isIdentifier(collE) ? lookupBound(collE.text, ctx.scope) : undefined;
        const readType = fromRead?.noun ?? null;
        if (readType && (v.length <= 2 || v === "item")) v = readType;
        else if (v.length <= 2) v = nameOf(st.expression, ctx.scope).replace(/ies$/, "y").replace(/s$/, "");
        label = `For each ${v}`;
        detail = `over ${nameOf(st.expression, ctx.scope)}`;
      } else if (ts.isForStatement(st)) {
        infinite = !st.condition;
        subtype = infinite ? "repeat" : "while";
        label = infinite ? "Repeat" : `While ${clip(question(st.condition!, ctx.scope), 32)}`;
        detail = infinite ? "until it exits" : clip(text(st.condition!), 60);
      } else {
        const cond = st.expression;
        infinite = cond.kind === ts.SyntaxKind.TrueKeyword;
        subtype = infinite ? "repeat" : "while";
        label = infinite ? "Repeat" : `While ${clip(question(cond, ctx.scope), 32)}`;
        detail = infinite ? "until it exits" : clip(text(cond), 60);
      }
      // A body that ends in `break` runs once and goes on.
      if (body.ends && body.endsBy === "break") infinite = false;
      // A body that always returns or throws runs at most once: it says how it leaves, and nothing loops back from there.
      const leaves = body.ends && (body.endsBy === "return" || body.endsBy === "throw");
      const lb = leaves ? armSeq(body, locOf(st), ctx, true) : body;
      const loop: Extract<Item, { t: "group" }> = { t: "group", c: { kind: "loop", subtype, label, detail, loc: locOf(st) }, body: leaves ? { ...lb, items: lb.items } : { items: body.items, ends: false }, infinite, ...(leaves && !infinite ? { bypass: true as const } : {}) };
      // A loop that only starts steps and never waits for one runs them side by side.
      if (!infinite && body.items.length > 0 && body.items.every((x) => x.t === "group" && x.aside && x.c.subtype === "background")) { loop.body.items = body.items.flatMap((x) => (x as Extract<Item, { t: "group" }>).body.items); asParallel(loop, false); }
      push([...pre, loop]);
      return { ends: false };
    }

    if (ts.isTryStatement(st)) {
      const from = items.length;
      const t = walkBlock(st.tryBlock.statements, { ...ctx, scope: newScope(ctx.scope), inTry: ctx.inTry || !!st.catchClause });
      const catchScope = newScope(ctx.scope);
      if (st.catchClause?.variableDeclaration) bindLocal(st.catchClause.variableDeclaration.name, catchScope);
      const onStop = !!st.catchClause && catchesOnlyCancellation(st.catchClause);
      const c = walkBlock(st.catchClause?.block.statements ?? [], { ...ctx, scope: catchScope, inCatch: onStop });
      // How the catch leaves: a return in a helper leaves the helper; a break or continue says so with its own end.
      if (c.ends && c.endsBy === "return" && ctx.inHelper) c.soft = "fn";
      if (c.ends && (c.endsBy === "break" || c.endsBy === "continue") && !ctx.inSwitch && c.items.length > 0) { const l = c.items[c.items.length - 1]!; if (!(l.t === "node" && l.node.kind === "end")) c.items.push(endNode(c.endsBy, locOf(st.catchClause!.block))); }
      const f = st.finallyBlock ? walkBlock(st.finallyBlock.statements, { ...ctx, scope: newScope(ctx.scope), inCatch: false }) : { items: [], ends: false };
      // What the guarded steps do when they are done: go on, or leave (`break`, `return`).
      // A body whose last step already ends the run (continue-as-new, an End) needs no second end.
      const lastT = t.items[t.items.length - 1];
      const closed = !!lastT && lastT.t === "node" && (!!lastT.terminal || lastT.node.kind === "end");
      const tail: Seq = t.ends && t.endsBy !== "throw" && c.items.length > 0 ? (closed ? { items: [], ends: true, endsBy: t.endsBy } : armSeq({ items: [], ends: true, endsBy: t.endsBy }, locOf(st.tryBlock), ctx)) : { items: [], ends: false };
      if (c.items.length > 0) items.push(...errorPath({ items: t.items, ends: false }, c, onStop, locOf(st.tryBlock), locOf(st.catchClause!), st.catchClause ? text(st.catchClause) : "", tail));
      else items.push(...t.items);
      // A finally block runs on every way out, failure included: framed so that is said, and every exit of the try passes through it.
      if (f.items.length > 0) {
        const fg = finallyGroup(f.items, locOf(st.finallyBlock!)) as Extract<Item, { t: "group" }>;
        const guarded = items.splice(from);
        items.push({ t: "fin", c: fg.c, body: { items: guarded, ends: false }, lane: { c: fg.c, body: fg.body } });
      }
      return t.ends && !c.items.length ? { ends: true, endsBy: t.endsBy } : { ends: false };
    }

    return { ends: false };
  }

  /**
   * A catch that compensates a cancellation and nothing else: it rethrows everything that
   * is not one before it does anything (`if (!isCancellation(err)) throw err;`), or its
   * whole body sits under `if (isCancellation(err))`.
   */
  function catchesOnlyCancellation(c: ts.CatchClause): boolean {
    const isCancelTest = (e: ts.Expression): boolean => /\bisCancellation\s*\(|instanceof\s+CancelledFailure\b/.test(text(e));
    const first = c.block.statements[0];
    if (!first || !ts.isIfStatement(first)) return false;
    const cond = unwrapExpr(first.expression);
    const negated = ts.isPrefixUnaryExpression(cond) && cond.operator === ts.SyntaxKind.ExclamationToken;
    if (negated && isCancelTest(cond.operand)) return stmtsOf(first.thenStatement).some((s) => ts.isThrowStatement(s));
    if (!negated && isCancelTest(cond) && !first.elseStatement) return c.block.statements.slice(1).every((s) => ts.isThrowStatement(s));
    return false;
  }

  /** Does an arm change which steps run? */
  function armMatters(s: Seq, ctx: Ctx): boolean {
    if (s.items.length > 0) return true;
    if (!s.ends) return false;
    if (s.endsBy === "throw") return false;
    return true;
  }

  function endNode(by: Seq["endsBy"], loc: Loc): Item {
    const label = by === "break" ? "Exit loop" : by === "continue" ? "Skip" : by === "throw" ? "Fail" : "End";
    const subtype = by === "break" ? "break" : by === "continue" ? "continue" : by === "throw" ? "fail" : "return";
    return { t: "node", node: { kind: "end", key: "end", subtype, label, labelSource: "derived", detail: "", loc }, terminal: by !== "break" && by !== "continue" };
  }

  function armSeq(s: Seq, loc: Loc, ctx: Ctx, throwsShow = false): Seq {
    // Leaving an inlined function or a switch is not an end: the flow goes on after it.
    const soft = !s.ends ? undefined : s.endsBy === "return" && ctx.inHelper ? "fn" as const : s.endsBy === "break" && ctx.inSwitch ? "switch" as const : undefined;
    if (soft) return { ...s, soft };
    if (s.items.length === 0 && s.ends && (armMatters(s, ctx) || (throwsShow && s.endsBy === "throw"))) return { items: [endNode(s.endsBy, loc)], ends: s.endsBy !== "break" && s.endsBy !== "continue", endsBy: s.endsBy };
    // An arm with steps that then leaves says how: End, Fail, Exit loop.
    const last = s.items[s.items.length - 1];
    const already = last && last.t === "node" && (last.terminal || last.node.kind === "end");
    if (s.items.length > 0 && s.ends && !already && !(ctx.inHelper && s.endsBy === "return")) {
      return { ...s, items: [...s.items, endNode(s.endsBy, loc)] };
    }
    return s;
  }

  const canFold = (d: Draft, viaOk: string | null): boolean => !!d.fold && (d.fold.via === undefined ? viaOk === null : d.fold.via === viaOk);

  function ifItems(st: ts.IfStatement, ctx: Ctx, prior: Item[]): Item[] {
    const cond = st.expression;
    const pre: Item[] = [];
    // `if (a && await approve(..))`: the awaited part is a step inside the yes arm.
    const parts = flattenLogical(unwrapExpr(cond), ts.SyntaxKind.AmpersandAmpersandToken);
    const stepIdx = parts.findIndex((p) => hasStep(p, ctx));
    if (parts.length > 1 && stepIdx > 0 && !st.elseStatement) {
      const head = parts.slice(0, stepIdx);
      const tail = parts.slice(stepIdx);
      const thenSeqInner = walkBlock(stmtsOf(st.thenStatement), ctx);
      // Inner: the step, then the rest of the condition as a fold on it.
      const innerItems: Item[] = [];
      for (const p of tail) innerItems.push(...walkExpr(p, st, ctx));
      const lastN = innerItems[innerItems.length - 1];
      let inner: Item[] = innerItems;
      if (lastN && lastN.t === "node" && canFold(lastN.node, null)) {
        inner = [...innerItems.slice(0, -1), makeBranch(lastN.node, foldArms(lastN.node, false, thenSeqInner, { items: [], ends: false }, ctx, st))];
      } else inner = [...innerItems, ...thenSeqInner.items];
      const d: Draft = { kind: "decision", key: "decision", subtype: "if", label: commentLabel(st) ?? questionLabel(joinLogical(head), ctx.scope), labelSource: commentLabel(st) ? "comment" : "derived", detail: head.map((h) => conditionText(h, ctx.scope)).join(" and "), loc: locOf(st) };
      return [makeBranch(d, [
        { id: "yes", label: "yes", seq: { items: inner, ends: false }, key: "y" },
        { id: "no", label: "no", seq: { items: [], ends: false }, key: "n" },
      ])];
    }

    // The condition's own steps run first, a helper awaited in it included.
    pre.push(...walkExpr(cond, st, ctx));

    const thenSeq = walkBlock(stmtsOf(st.thenStatement), childCtx(ctx));
    const elseSeq = st.elseStatement ? walkBlock(stmtsOf(st.elseStatement), childCtx(ctx)) : { items: [], ends: false };
    // Fold into the step just before: `const ok = await condition(.., timeout); if (!ok) ..`
    let neg = false;
    let probe = unwrapExpr(cond);
    while (ts.isPrefixUnaryExpression(probe) && probe.operator === ts.SyntaxKind.ExclamationToken) { neg = !neg; probe = unwrapExpr(probe.operand); }
    let via: string | null = null;
    if (ts.isPropertyAccessExpression(probe) && ts.isIdentifier(unwrapExpr(probe.expression))) { via = probe.name.text; probe = unwrapExpr(probe.expression); }
    if (ts.isIdentifier(probe) && lookupNegated(probe.text, ctx.scope)) neg = !neg;
    const bound = ts.isIdentifier(probe) ? lookupBound(probe.text, ctx.scope) : pre.length > 0 && pre[pre.length - 1]!.t === "node" ? (pre[pre.length - 1] as { node: Draft }).node : undefined;
    const last = pre.length > 0 ? pre[pre.length - 1] : prior[prior.length - 1];
    const folds = !!bound && canFold(bound, via) && !!last && last.t === "node" && last.node === bound && !bound.branches?.length;
    // A wait that ran out of time and then fails is an outcome of the wait, not error
    // handling: drawn. (`if (!r.ok) throw` after a call stays invisible.)
    const outcome = folds && bound!.fold!.via === undefined;
    const matters = (q: Seq) => armMatters(q, ctx) || (outcome && q.ends && q.endsBy === "throw");
    if (!matters(thenSeq) && !matters(elseSeq)) return pre;
    if (folds && bound) {
      const arms = foldArms(bound, neg, thenSeq, elseSeq, ctx, st, outcome);
      if (pre.length > 0) { pre[pre.length - 1] = makeBranch(bound, arms); return pre; }
      prior.pop();
      return [makeBranch(bound, arms)];
    }

    const sl = locOf(st);
    const dloc: Loc = { file: sl.file, line: sl.line, endLine: locOf(st.expression).endLine };
    // A guard (`if (x) return;`) reads as the question that lets the run go on.
    if (!st.elseStatement && thenSeq.items.length === 0 && thenSeq.ends && !commentLabel(st)) {
      const d: Draft = { kind: "decision", key: "decision", subtype: "if", label: `${cap(clip(question(cond, ctx.scope, true), 44))}?`, labelSource: "derived", detail: `continue unless ${conditionText(cond, ctx.scope)}`, loc: dloc };
      return [...pre, makeBranch(d, [
        { id: "yes", label: "yes", seq: { items: [], ends: false }, key: "" },
        { id: "no", label: "no", seq: armSeq(thenSeq, locOf(st.thenStatement), ctx), key: text(st.thenStatement) },
      ])];
    }
    const d: Draft = { kind: "decision", key: "decision", subtype: "if", label: questionLabel(cond, ctx.scope), labelSource: "derived", detail: conditionText(cond, ctx.scope), loc: dloc };
    return [...pre, makeBranch(d, [
      { id: "yes", label: "yes", seq: armSeq(thenSeq, locOf(st.thenStatement), ctx), key: text(st.thenStatement) },
      // `if (ok) { steps } else { throw }`: the else arm is a way the run fails.
      { id: "no", label: "no", seq: armSeq(elseSeq, st.elseStatement ? locOf(st.elseStatement) : locOf(st), ctx, !!st.elseStatement && thenSeq.items.length > 0 && !ctx.inTry), key: st.elseStatement ? text(st.elseStatement) : "" },
    ])];
  }

  function childCtx(ctx: Ctx): Ctx {
    return { ...ctx, scope: newScope(ctx.scope) };
  }

  function foldArms(n: Draft, neg: boolean, thenSeq: Seq, elseSeq: Seq, ctx: Ctx, st: ts.IfStatement, throwsShow = false): Arm[] {
    const f = n.fold!;
    const truthy = neg ? elseSeq : thenSeq;
    const falsy = neg ? thenSeq : elseSeq;
    const loc = locOf(st);
    return [
      { id: f.truthy[0], label: f.truthy[1], seq: armSeq(truthy, loc, ctx, throwsShow), key: "t" },
      { id: f.falsy[0], label: f.falsy[1], seq: armSeq(falsy, loc, ctx, throwsShow), key: "f" },
    ];
  }

  /** Whether an expression holds a step, without building one. */
  function hasStep(e: ts.Expression, ctx: Ctx): boolean {
    let found = false;
    const visit = (x: ts.Node) => {
      if (found || ts.isArrowFunction(x) || ts.isFunctionExpression(x)) return;
      if (ts.isCallExpression(x)) { const s = specOf(x, ctx); if (s && (s.t === "step" || s.t === "each")) { found = true; return; } }
      ts.forEachChild(x, visit);
    };
    visit(e);
    return found;
  }

  function switchRun(stmts: readonly ts.Statement[], i: number): { disc: ts.Expression; node: Draft; cases: Array<{ label: string; body: readonly ts.Statement[] }> } | null {
    const eqOf = (s: ts.Statement | undefined): { disc: string; discE: ts.Expression; lit: string } | null => {
      if (!s || !ts.isIfStatement(s) || s.elseStatement) return null;
      const e = unwrapExpr(s.expression);
      if (!ts.isBinaryExpression(e) || e.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) return null;
      if (!ts.isStringLiteralLike(e.right) && !ts.isNumericLiteral(e.right)) return null;
      return { disc: text(e.left), discE: e.left, lit: e.right.text };
    };
    const first = eqOf(stmts[i]);
    if (!first) return null;
    const cases: Array<{ label: string; body: readonly ts.Statement[] }> = [];
    for (let j = i; j < stmts.length; j++) {
      const q = eqOf(stmts[j]);
      if (!q || q.disc !== first.disc) break;
      cases.push({ label: q.lit, body: stmtsOf((stmts[j] as ts.IfStatement).thenStatement) });
    }
    if (cases.length < 2) return null;
    const firstIf = stmts[i] as ts.IfStatement;
    const l = locOf(firstIf);
    return {
      disc: first.discE,
      node: { kind: "decision", key: "decision", subtype: "switch", label: "", labelSource: "derived", detail: `on ${clip(first.disc, 60)}`, loc: { file: l.file, line: l.line, endLine: locOf(firstIf.expression).endLine } },
      cases,
    };
  }

  /** The label a switch on `disc` gets: its own comment, or the comment where its value was computed (one hop). */
  function discLabel(disc: ts.Expression, ctx: Ctx): { label: string; source: LabelSource } {
    const u = unwrapExpr(disc);
    if (ts.isIdentifier(u)) {
      const sf = u.getSourceFile();
      const decl = findDecl(sf, u.text);
      if (decl) {
        const init = (decl.declarationList.declarations[0]?.initializer);
        // A comment that already labelled the step computing the value is the step's, not the switch's.
        const l = init && hasStep(init, ctx) ? null : commentLabel(decl);
        if (l) return { label: l, source: "comment" };
        if (init) {
          for (const id of identifiersIn(init)) {
            const d2 = findDecl(sf, id);
            const l2 = d2 ? commentLabel(d2) : null;
            if (l2) return { label: l2, source: "comment" };
          }
        }
      }
    }
    return { label: `By ${nameOf(disc, ctx.scope)}`, source: "derived" };
  }

  function findDecl(sf: ts.SourceFile, name: string): ts.VariableStatement | null {
    let out: ts.VariableStatement | null = null;
    const visit = (n: ts.Node) => {
      if (out) return;
      if (ts.isVariableStatement(n) && n.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === name)) { out = n; return; }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return out;
  }

  function identifiersIn(n: ts.Node): string[] {
    const out: string[] = [];
    const visit = (x: ts.Node) => { if (ts.isIdentifier(x) && !out.includes(x.text)) out.push(x.text); ts.forEachChild(x, visit); };
    visit(n);
    return out;
  }

  function switchItems(disc: ts.Expression, cases: Array<{ label: string; stmts: readonly ts.Statement[] }>, d: Draft, ctx: Ctx, fromIfs: boolean): Item[] {
    const dl = fromIfs ? discLabel(disc, ctx) : null;
    const node: Draft = dl ? { ...d, label: dl.label, labelSource: dl.source } : d;
    const arms: Arm[] = cases.map((c, k) => {
      const cctx = fromIfs ? childCtx(ctx) : { ...childCtx(ctx), inSwitch: true };
      const s = walkBlock(c.stmts, cctx);
      if (!fromIfs) trimSoft(s.items, "switch");
      // A case that ends in its own `break` simply ends; one that returns or throws leaves more than the switch.
      const q = !fromIfs && s.ends && s.endsBy === "break" ? { items: s.items, ends: false } : s;
      // A case of a real switch that only throws is a way the run fails, not a guard.
      return { id: `case${k}`, label: c.label, seq: armSeq(q, node.loc, cctx, !fromIfs && !ctx.inTry), key: c.stmts.map((x) => text(x)).join("\n") };
    });
    if (fromIfs && !cases.some((c) => /^(else|default)$/.test(c.label))) arms.push({ id: "else", label: "else", seq: { items: [], ends: false }, key: "" });
    if (arms.every((a) => !armMatters(a.seq, ctx))) return [];
    const it = makeBranch(node, arms);
    if (!fromIfs && it.t === "branch") it.sw = true;
    // A switch arm that returns from a helper leaves the helper; `leaves` sees it through the branch.
    return [it];
  }

  /** A branch, after merging arms that say the same thing. */
  function makeBranch(node: Draft, arms: Arm[]): Item {
    // Identical bodies merge: `case "up": dig(); case "down": dig();` is one arm.
    const merged: Arm[] = [];
    for (const a of arms) {
      const twin = a.key && a.seq.items.length > 0 ? merged.find((m) => m.key === a.key) : undefined;
      if (twin) { twin.label = `${twin.label}, ${a.label}`; absorbSites(twin.seq, a.seq); }
      else merged.push({ ...a });
    }
    // An `else` arm that never existed (from if-chains) and matches an empty arm folds into it.
    const empties = merged.filter((a) => a.seq.items.length === 0 && !a.seq.ends);
    if (empties.length > 1) {
      const keep = empties[0]!;
      keep.label = empties.map((e) => e.label).join(", ");
      for (const e of empties.slice(1)) merged.splice(merged.indexOf(e), 1);
    }
    // Two single-step arms calling the same thing collapse to one node.
    const singles = merged.map((a) => a.seq.items.length === 1 && a.seq.items[0]!.t === "node" && !a.seq.ends ? (a.seq.items[0] as { node: Draft }).node : null);
    if (node.kind === "decision" && node.subtype === "if" && merged.length >= 2 && singles.every((s) => s && s.callee && s.callee === singles[0]!.callee && s.kind !== "unknown")) {
      const first = singles[0]!;
      const sites = singles.flatMap((s) => s!.sites ?? []);
      const sameName = singles.every((s) => s!.name === first.name);
      const { name: _n, ...rest } = first;
      return { t: "node", node: {
        ...(sameName ? first : { ...rest, key: first.key.split(":")[0]! }),
        ...(sites.length > 0 ? { sites } : {}),
        detail: clip([...new Set(singles.map((s) => s!.detail.replace(/^signal (\S+).*/, "$1")))].join(" or "), 90),
        loc: { file: first.loc.file, line: Math.min(node.loc.line, first.loc.line), endLine: Math.max(...singles.map((s) => s!.loc.endLine)) },
      } };
    }
    node.branches = merged.map((a) => ({ id: a.id, label: a.label }));
    return { t: "branch", node, arms: merged };
  }

  /** The first sentence of the comment directly above a workflow function. Never a section rule. */
  function titleOf(fn: FnLike): string | undefined {
    let st: ts.Node = fn;
    while (st.parent && !ts.isSourceFile(st.parent)) st = st.parent;
    const source = st.getSourceFile().getFullText();
    const ranges = ts.getLeadingCommentRanges(source, st.getFullStart());
    const last = ranges?.[ranges.length - 1];
    if (!last) return undefined;
    if (lineOf(st, last.end) !== lineOf(st, st.getStart()) - 1) return undefined;
    const raw = source.slice(last.pos, last.end);
    const body = raw.startsWith("/*")
      ? raw.replace(/^\/\*+/, "").replace(/\*+\/$/, "").split("\n").map((l) => l.replace(/^\s*\*\s?/, "").trim())
      : [raw.replace(/^\/\/+/, "").trim()];
    // The first sentence: the first paragraph's lines joined, so a sentence that wraps is not cut at the line end.
    const at = body.findIndex((l) => l.length > 0 && !l.startsWith("@"));
    if (at < 0) return undefined;
    let stop = body.findIndex((l, k) => k > at && (l.length === 0 || l.startsWith("@")));
    if (stop < 0) stop = body.length;
    const first = body.slice(at, stop).join(" ");
    if (/[─━═]{2,}/.test(first)) return undefined;
    const sentence = first.split(/(?<=[.!?])\s/)[0]!.replace(/[.:;,]+$/, "").trim();
    return sentence ? clip(cap(sentence), 72) : undefined;
  }

  // ── Emit: the walk's tree as flat nodes, regions and edges, with stable ids ──
  // ── A decision exists only where it changes which steps run ──
  // Inlined helpers bring their own ifs and loops. One with no step in any arm, whose early
  // returns skip no step either, says nothing about the workflow: it is not drawn. Checked
  // after inlining, from the inside out, so a helper of pure checks leaves nothing behind.
  const substantive = (d: Draft) => !d.dead && d.kind !== "decision" && !(d.kind === "end" && (d.label === "Skip" || d.label === "Exit loop"));
  const hasSub = (items: Item[]) => draftsOf(items).some(substantive);
  /** The ways out a sequence takes besides falling off its end: leaving the helper, the switch, or the loop round. */
  function leavesBy(s: Seq, out = { fn: false, sw: false, loop: false, hard: false }): { fn: boolean; sw: boolean; loop: boolean; hard: boolean } {
    if (s.ends) { if (s.soft === "fn") out.fn = true; else if (s.soft === "switch") out.sw = true; else if (s.endsBy === "break" || s.endsBy === "continue") out.loop = true; else out.hard = true; }
    for (const it of s.items) {
      if (it.t === "node") { if (it.node.kind === "end" && (it.node.label === "Skip" || it.node.label === "Exit loop")) out.loop = true; }
      else if (it.t === "branch") for (const a of it.arms) leavesBy(a.seq, out);
      else if (it.t === "group") { if (it.c.kind !== "loop") leavesBy(it.body, out); else { const o = leavesBy(it.body); out.fn ||= o.fn; out.hard ||= o.hard; } }
      else if (it.t === "fork") for (const a of it.arms) leavesBy(a, out);
      else if (it.t === "try" || it.t === "fin") { leavesBy(it.body, out); leavesBy(it.lane.body, out); }
    }
    return out;
  }
  function prune(s: Seq, later: boolean, inLoop: boolean): void {
    let after = later;
    for (let i = s.items.length - 1; i >= 0; i--) {
      const it = s.items[i]!;
      if (it.t === "branch") {
        for (const a of it.arms) prune(a.seq, after, inLoop);
        if (it.node.kind === "decision" && !it.arms.some((a) => hasSub(a.seq.items))) {
          const o = { fn: false, sw: false, loop: false, hard: false };
          for (const a of it.arms) leavesBy(a.seq, o);
          if (!o.hard && !((o.fn || o.sw) && (after || inLoop)) && !(o.loop && inLoop)) { s.items.splice(i, 1); continue; }
        }
      } else if (it.t === "frame") prune(it.body, false, false);
      else if (it.t === "group") prune(it.body, it.c.kind === "loop" ? false : after, it.c.kind === "loop" ? hasSub(it.body.items) : inLoop);
      else if (it.t === "fork") for (const a of it.arms) prune(a, after, inLoop);
      else if (it.t === "try" || it.t === "fin") { prune(it.body, after, inLoop); prune(it.lane.body, after, inLoop); }
      // A frame, loop or parallel region left with nothing in it is not drawn.
      if ((it.t === "frame" || it.t === "group") && draftsOf(it.body.items).every((d) => d.dead) && !leavesAny(it.body)) { s.items.splice(i, 1); continue; }
      if (it.t === "fork" && it.arms.every((a) => draftsOf(a.items).every((d) => d.dead))) { s.items.splice(i, 1); continue; }
      after ||= hasSub([it]);
    }
  }
  const leavesAny = (s: Seq) => { const o = leavesBy(s); return o.fn || o.sw || o.loop || o.hard; };

  function emit(name: string, fn: FnLike, seq: Seq, handlers: HandlerDraft[], title: string | undefined): Workflow {
    prune(seq, false, false);
    for (const h of handlers) if (h.body) { prune(h.body, false, false); if (!hasSub(h.body.items)) delete h.body; }
    const nodes: StepNode[] = [];
    const regions: Region[] = [];
    const edges: Edge[] = [];
    const body: string[] = [];
    const counts = new Map<string, number>();
    const take = (base: string): string => { const n = (counts.get(base) ?? 0) + 1; counts.set(base, n); return `${base}#${n}`; };
    type Port = { node: string; arm?: string; label?: string; /** As a lane's target: reached by a loop-back edge with this id tag. */ back?: string };
    const seen = new Set<string>();
    const connect = (from: Port[], to: Port[], kind: Edge["kind"] = "flow", tag = "") => {
      for (const f of from) for (const t of to) {
        if (f.node.startsWith(LANE)) { const [k, n] = f.node.slice(LANE.length).split(":"); lanes[Number(n)]!.after[k as "e" | "r" | "b" | "s"].push(kind === "loop-back" ? { ...t, back: tag } : t); continue; }
        const id = `${f.node}->${t.node}${f.arm ? `:${f.arm}` : ""}${tag}`;
        if (seen.has(id)) continue;
        seen.add(id);
        edges.push({ id, from: f.node, to: t.node, ...(f.arm ? { arm: f.arm } : {}), ...(f.label ? { label: f.label } : {}), kind });
      }
    };
    /** `after`: what follows the try, for a catch that carries on instead of rethrowing. */
    const lanes: Array<{ c: RDraft; body: Seq; parent?: string; of: string; /** What each way out of the lane leads to: falling off its end, leaving the helper, break, continue. */ after: { e: Port[]; r: Port[]; b: Port[]; s: Port[] } }> = [];
    const layLane = (lane: (typeof lanes)[number], id: string) => {
      const b = laySeq(lane.body, id);
      for (const [from, to] of [[b.exits, lane.after.e], [b.returns, lane.after.r], [b.breaks, lane.after.b], [b.skips, lane.after.s]] as const) {
        connect(from, to.filter((t) => t.back === undefined));
        for (const t of to) if (t.back !== undefined) connect(from, [t], "loop-back", t.back);
      }
    };
    const LANE = "\u0000lane";
    /** Where named steps are counted: the workflow, or the handler being laid out. */
    let named = name;
    const childrenOf = (parent?: string): string[] => parent ? regions.find((r) => r.id === parent)!.children : body;

    function nodeId(d: Draft, parent?: string): string {
      // A named step is one thing in the workflow: counted across it. Structure is counted where it sits.
      return d.key.includes(":") ? take(`${named}/${d.key.replace(/[^A-Za-z0-9_.:\-]+/g, "-")}`) : take(`${parent ?? name}/${d.key}`);
    }
    function addNode(d: Draft, parent?: string): StepNode {
      const id = nodeId(d, parent);
      const n: StepNode = {
        id, kind: d.kind, ...(d.subtype ? { subtype: d.subtype } : {}), label: d.label, labelSource: d.labelSource,
        ...(d.detail ? { detail: d.detail } : {}), ...(d.name ? { name: d.name } : {}), ...(d.summary ? { summary: d.summary } : {}),
        ...(d.durationMs !== undefined ? { durationMs: d.durationMs } : {}),
        ...(d.timeout ? { timeout: true as const } : {}),
        ...(d.waitsFor ? { waitsFor: d.waitsFor } : {}), ...(d.unknown ? { unknown: d.unknown } : {}),
        ...(parent ? { region: parent } : {}), loc: d.loc, ...(d.sites && d.sites.length > 0 ? { sites: d.sites } : {}),
      };
      nodes.push(n);
      childrenOf(parent).push(id);
      return n;
    }
    function addRegion(c: RDraft, id: string, parent: string | undefined, listed: boolean): Region {
      const r: Region = { id, kind: c.kind, ...(c.subtype ? { subtype: c.subtype } : {}), label: c.label, ...(c.detail ? { detail: c.detail } : {}), ...(parent ? { parent } : {}), children: [], ...(c.of ? { of: c.of } : {}), loc: c.loc };
      if (listed) childrenOf(parent).push(id);
      regions.push(r);
      return r;
    }

    /** `returns`: ports that leave the inlined function they are in. `swb`: ports that leave the enclosing switch. */
    interface Box { any: boolean; entries: Port[]; exits: Port[]; breaks: Port[]; returns: Port[]; swb: Port[]; /** `continue` ends, for a finally that they pass through. */ skips: Port[] }

    function layItem(it: Item, parent?: string): Box {
      if (it.t === "node") {
        const n = addNode(it.node, parent);
        const isEnd = it.node.kind === "end";
        const isBreak = isEnd && it.node.label === "Exit loop";
        if (it.node.kind === "continue-as-new") connect([{ node: n.id }], [{ node: startId }], "loop-back");
        return { any: true, entries: [{ node: n.id }], exits: it.terminal || isEnd ? [] : [{ node: n.id }], breaks: isBreak ? [{ node: n.id }] : [], returns: [], swb: [], skips: isEnd && it.node.label === "Skip" ? [{ node: n.id }] : [] };
      }
      if (it.t === "frame") {
        const b = laySeq(it.body, parent);
        return { ...b, exits: [...b.exits, ...b.returns], returns: [] };
      }
      if (it.t === "branch") {
        const n = addNode(it.node, parent);
        n.arms = it.arms.map((a) => ({ id: a.id, label: a.label }));
        const exits: Port[] = [];
        const breaks: Port[] = [];
        const returns: Port[] = [];
        const swb: Port[] = [];
        const skips: Port[] = [];
        for (const a of it.arms) {
          if (a.seq.items.length > 0) continue;
          const port = { node: n.id, arm: a.id, label: a.label };
          if (!a.seq.ends) exits.push(port);
          else if (a.seq.soft === "fn") returns.push(port);
          else if (a.seq.soft === "switch") (it.sw ? exits : swb).push(port);
        }
        for (const a of it.arms) {
          if (a.seq.items.length === 0) continue;
          const rid = `${n.id}:${a.id}`;
          addRegion({ kind: "arm", label: a.label, detail: "", loc: it.node.loc, of: n.id }, rid, parent, false);
          n.arms.find((x) => x.id === a.id)!.region = rid;
          const b = laySeq(a.seq, rid);
          connect([{ node: n.id, arm: a.id, label: a.label }], b.entries);
          exits.push(...b.exits);
          breaks.push(...b.breaks);
          returns.push(...b.returns);
          skips.push(...b.skips);
          (it.sw ? exits : swb).push(...b.swb);
        }
        return { any: true, entries: [{ node: n.id }], exits, breaks, returns, swb, skips };
      }
      if (it.t === "group") {
        const id = take(`${parent ?? name}/${it.c.kind}`);
        addRegion(it.c, id, parent, true);
        const b = laySeq(it.body, id);
        if (it.c.kind === "loop") {
          // The round ends and the next one starts: an edge back to the first step, so the frame reads as a loop.
          connect([...b.exits, ...b.skips], b.entries, "loop-back", "~next");
          return { ...b, exits: it.infinite ? b.breaks : [...b.exits, ...b.breaks], breaks: [], skips: [] };
        }
        return b;
      }
      if (it.t === "fork") {
        const id = take(`${parent ?? name}/${it.c.kind}`);
        addRegion(it.c, id, parent, true);
        const entries: Port[] = [];
        const exits: Port[] = [];
        const breaks: Port[] = [];
        const returns: Port[] = [];
        const swb: Port[] = [];
        const skips: Port[] = [];
        it.arms.forEach((a, i) => {
          const rid = `${id}:${i + 1}`;
          addRegion({ kind: "arm", label: `branch ${i + 1}`, detail: "", loc: it.c.loc, of: id }, rid, id, true);
          const b = laySeq(a, rid);
          entries.push(...b.entries); exits.push(...b.exits); breaks.push(...b.breaks); returns.push(...b.returns); swb.push(...b.swb); skips.push(...b.skips);
        });
        return { any: true, entries, exits, breaks, returns, swb, skips };
      }
      if (it.t === "fin") {
        const b = laySeq(it.body, parent);
        const fid = take(`${parent ?? name}/group`);
        addRegion(it.lane.c, fid, parent, true);
        const f = laySeq(it.lane.body, fid);
        connect([...b.exits, ...b.returns, ...b.breaks, ...b.swb, ...b.skips], f.entries);
        // After the finally, the flow goes wherever the way out it took was going.
        const on = (ports: Port[]) => (ports.length > 0 ? f.exits : []);
        return { any: true, entries: b.entries.length > 0 ? b.entries : f.entries, exits: b.exits.length > 0 || !b.any ? f.exits : [], breaks: [...on(b.breaks), ...f.breaks], returns: [...on(b.returns), ...f.returns], swb: [...on(b.swb), ...f.swb], skips: f.skips };
      }
      // try: the guarded steps in place, the compensation as a lane after the flow.
      const id = take(`${parent ?? name}/try`);
      addRegion(it.c, id, parent, true);
      const b = laySeq(it.body, id);
      lanes.push({ c: it.lane.c, body: it.lane.body, ...(parent ? { parent } : {}), of: id, after: { e: [], r: [], b: [], s: [] } });
      // A catch that does not rethrow hands on to whatever follows the try: a stand-in port, wired when the lane is laid.
      // The same for a catch that returns from a helper, breaks or continues: it leads where that leads.
      const o = leavesBy(it.lane.body);
      const loopEnds = draftsOf(it.lane.body.items).filter((d) => d.kind === "end").map((d) => d.subtype);
      const port = (k: string): Port[] => [{ node: `${LANE}${k}:${lanes.length - 1}` }];
      return { ...b, exits: it.lane.body.ends ? b.exits : [...b.exits, ...port("e")], returns: o.fn ? [...b.returns, ...port("r")] : b.returns, breaks: loopEnds.includes("break") ? [...b.breaks, ...port("b")] : b.breaks, skips: loopEnds.includes("continue") ? [...b.skips, ...port("s")] : b.skips };
    }

    function laySeq(s: Seq, parent?: string): Box {
      let entries: Port[] | null = null;
      let prev: Port[] | null = null;
      const breaks: Port[] = [];
      const returns: Port[] = [];
      const swb: Port[] = [];
      const skips: Port[] = [];
      let any = false;
      const asideExits: Port[] = [];
      let carry: Port[] = [];
      for (const it of s.items) {
        if (it.t === "node" && it.node.dead) continue;
        // An End after something that never hands on (an endless loop, arms that all end) is never reached: not drawn.
        if (it.t === "node" && it.node.kind === "end" && prev && prev.length === 0) continue;
        const b = layItem(it, parent);
        if (!b.any && b.entries.length === 0) continue;
        if (prev) connect(prev, b.entries);
        if (carry.length > 0 && !(it.t === "group" && (it.aside || it.bypass))) { connect(carry, b.entries); carry = []; }
        // Before the first step that hands on, everything laid is a way in (a background frame, then the main line).
        if (!prev) entries = [...(entries ?? []), ...b.entries];
        any = true;
        // A background frame is a side branch: the main line goes on from where it was.
        if (it.t === "group" && it.aside) { asideExits.push(...b.exits); continue; }
        // A loop that always leaves in its first round: the main line goes on from before it (no round), its own ways out are kept.
        if (it.t === "group" && it.bypass) { breaks.push(...b.breaks); returns.push(...b.returns); swb.push(...b.swb); skips.push(...b.skips); carry.push(...b.exits); continue; }
        prev = b.exits;
        breaks.push(...b.breaks); returns.push(...b.returns); swb.push(...b.swb); skips.push(...b.skips);
      }
      // Nothing but background frames: what follows can only be drawn after them.
      if (!prev && asideExits.length > 0) prev = asideExits;
      if (carry.length > 0) prev = [...(prev ?? []), ...carry];
      // A sequence that returns or throws hands nothing on; one that leaves a helper or a switch hands on to what follows that.
      if (s.ends && s.soft === "fn") returns.push(...(prev ?? []));
      if (s.ends && s.soft === "switch") swb.push(...(prev ?? []));
      return { any, entries: entries ?? [], exits: s.ends ? [] : prev ?? [], breaks, returns, swb, skips };
    }

    const startId = `${name}/start`;
    nodes.push({ id: startId, kind: "start", label: "Start", labelSource: "derived", detail: name, loc: locOf(fn) });
    body.push(startId);
    // A final `return` at the end of the function is the natural end too: it gets the same End as falling off.
    const lastMain = seq.items[seq.items.length - 1];
    if (seq.ends && seq.endsBy === "return" && !seq.soft && !(lastMain && lastMain.t === "node" && (lastMain.terminal || lastMain.node.kind === "end"))) seq = { ...seq, ends: false };
    const main = laySeq(seq);
    connect([{ node: startId }], main.entries);
    // The normal path ends by falling off the end of the function: an End there, so every path visibly ends.
    if (main.exits.length > 0 || main.returns.length > 0) {
      const endId = take(`${name}/end`);
      nodes.push({ id: endId, kind: "end", subtype: "return", label: "End", labelSource: "derived", detail: "", loc: { ...locOf(fn), line: locOf(fn).endLine } });
      body.push(endId);
      connect([...main.exits, ...main.returns], [{ node: endId }]);
    }
    // Compensation lanes, in the order their try was met. A lane may hold a try of its own.
    for (let i = 0; i < lanes.length; i++) {
      const lane = lanes[i]!;
      const id = take(`${lane.parent ?? name}/compensation`);
      addRegion({ ...lane.c, of: lane.of }, id, lane.parent, true);
      layLane(lane, id);
    }
    // Handlers: listed beside the flow; a body that holds steps is its own region.
    const outHandlers: Handler[] = [];
    for (const h of handlers) {
      const id = take(`${name}/handler:${h.kind}:${h.name ? h.name.replace(/[^A-Za-z0-9_.*\-]+/g, "-") : "unknown"}`).replace(/#1$/, "");
      const entry: Handler = { id, kind: h.kind, ...(h.name !== undefined ? { name: h.name } : {}), ...(h.unknown ? { unknown: h.unknown } : {}), loc: h.loc };
      if (h.body) {
        const rid = `${id}/steps`;
        const said = h.name && h.name !== "*" ? words(h.name) : "a message";
        const label = h.kind === "update" ? `When told ${said}` : h.kind === "signal" ? `When ${said} arrives` : `When asked ${said}`;
        const detail = h.kind === "query" ? "query handler: must not run steps" : `${h.kind} handler: runs beside the flow, each time it is sent`;
        regions.push({ id: rid, kind: "handler", subtype: h.kind, label, detail, children: [], of: id, loc: h.loc });
        const from = lanes.length;
        // A handler is a scope of its own: a step added to it moves no id of the main flow, and the reverse.
        named = rid;
        laySeq(h.body, rid);
        for (let i = from; i < lanes.length; i++) {
          const lane = lanes[i]!;
          const lid = take(`${lane.parent ?? rid}/compensation`);
          addRegion({ ...lane.c, of: lane.of }, lid, lane.parent ?? rid, true);
          layLane(lane, lid);
        }
        named = name;
        entry.region = rid;
      }
      outHandlers.push(entry);
    }
    // Edges in reading order: by where they leave from, then where they go.
    const at = new Map(nodes.map((x, i) => [x.id, i]));
    edges.sort((x, y) => (at.get(x.from)! - at.get(y.from)!) || (at.get(x.to)! - at.get(y.to)!));
    // The natural End is drawn only if some path reaches it (a catch that was to lead there may itself end the run).
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i]!;
      if (n.kind !== "end" || n.id.lastIndexOf("/end#") !== name.length || !n.id.startsWith(name) || edges.some((e) => e.to === n.id)) continue;
      nodes.splice(i, 1);
      const at = body.indexOf(n.id); if (at >= 0) body.splice(at, 1);
    }
    // Last check on the drawn graph: a decision whose arms all lead to the same node decides nothing. It goes; what led to it leads on.
    for (let again = true; again; ) {
      again = false;
      for (const n of nodes) {
        if (n.kind !== "decision") continue;
        const out = edges.filter((e) => e.from === n.id);
        if (out.length < 2 || new Set(out.map((e) => e.to)).size !== 1) continue;
        const to = out[0]!.to;
        for (const e of edges) if (e.to === n.id) e.to = to;
        for (let i = edges.length - 1; i >= 0; i--) if (edges[i]!.from === n.id) edges.splice(i, 1);
        for (let i = edges.length - 1; i >= 0; i--) if (edges.findIndex((x) => x.from === edges[i]!.from && x.to === edges[i]!.to && x.label === edges[i]!.label) !== i) edges.splice(i, 1);
        nodes.splice(nodes.indexOf(n), 1);
        for (const list of [body, ...regions.map((r) => r.children)]) { const at = list.indexOf(n.id); if (at >= 0) list.splice(at, 1); }
        again = true;
        break;
      }
    }
    return { name, ...(title ? { title } : {}), loc: locOf(fn), body, nodes, regions, edges, handlers: outHandlers };
  }

  // ── Workflows ──
  //
  // What Temporal registers is every function the Worker's workflows module exports. From
  // source alone the analyser cannot know which file that is, so the rule is:
  //   - a candidate is a function exported by an entry file, directly or through re-exports
  //     (`export * from`, `export { a as b } from`, `export const b = impl.a`), async or not;
  //   - never one declared in a file that imports the client, worker, activity or testing
  //     package and no workflow module: that is code on the other side;
  //   - it is listed when it holds a step (an activity, child, timer, wait, signal sent,
  //     continue-as-new, version gate or handler). Decisions and returns alone are not steps;
  //   - a call that cannot be followed counts only where the file ties the function to
  //     Temporal (it imports a workflow module, or the function or file is named a workflow);
  //   - an exported function another workflow calls is a helper when it runs a function it is
  //     handed, or when nothing else in its file is a workflow of its own.
  const explicit = opts.workflows && opts.workflows.length > 0 ? opts.workflows : null;
  interface Found { name: string; ref: FnRef; file: FileInfo; entry: FileInfo; seq: Seq; wf: WfState; real: number; unknown: number; out?: Workflow }
  const found: Found[] = [];
  const fnOf = (b: Binding | undefined): FnRef | undefined => {
    if (b?.k === "fn") return b.ref;
    if (b?.k === "const") { const c = chainOf(b.expr, b.scope); if (c && c.root.t === "fn" && c.segs.length === 0 && c.root.ref.name !== "") return c.root.ref; }
    return undefined;
  };
  function exportNames(file: FileInfo, depth = 0, seen = new Set<FileInfo>()): string[] {
    if (depth > 12 || seen.has(file)) return [];
    seen.add(file);
    const names = [...file.exports.keys()];
    for (const spec of file.stars) {
      const target = resolveSpec(spec, file.path);
      if (!target) { if (isProjectSpec(spec)) diagnostics.push({ severity: "warning", message: `${file.rel} re-exports "${spec}", which could not be read: workflows exported from it are not listed`, file: file.rel }); continue; }
      for (const n of exportNames(target, depth + 1, seen)) if (n !== "default" && !names.includes(n)) names.push(n);
    }
    return names;
  }
  const entryFiles: FileInfo[] = [];
  for (const entry of entries) {
    const file = loadFile(entry);
    if (!file) diagnostics.push({ severity: "warning", message: `could not read ${relOf(entry)}`, file: relOf(entry) });
    else entryFiles.push(file);
  }
  const candidates: Array<{ name: string; ref: FnRef; entry: FileInfo }> = [];
  // Functions under their own names first, then what barrels re-export, so a directory scan names a
  // function the same way whether or not a barrel sits beside it.
  for (const direct of [true, false]) {
    for (const file of entryFiles) {
      for (const exported of exportNames(file)) {
        const own = file.exports.get(exported);
        const ref = fnOf(exportOf(file, exported));
        if (!ref || ref.fn.asteriskToken) continue;
        const isDirect = ref.scope.file === file && !!own && "local" in own && file.scope.b.get(own.local)?.k === "fn";
        if (isDirect !== direct) continue;
        const name = exported === "default" ? (ref.name || "default") : exported;
        const twin = candidates.find((c) => c.ref.fn === ref.fn);
        if (twin) {
          if (twin.name !== name && !direct) diagnostics.push({ severity: "info", message: `${twin.name} (${ref.scope.file.rel}) is also exported as "${name}" by ${file.rel}; it is listed as "${twin.name}". Pass ${file.rel} alone to list it under the exported name.`, file: file.rel });
          continue;
        }
        if (ref.scope.file.host && !explicit) continue;
        candidates.push({ name, ref, entry: file });
      }
    }
  }
  const startedAsChild = new Set<ts.Node>();
  const tally = (q: Seq, t = { real: 0, unknown: 0 }): { real: number; unknown: number } => {
    for (const it of q.items) {
      if (it.t === "node" || it.t === "branch") {
        if (it.node.dead) continue;
        if (it.node.kind === "unknown") t.unknown++; else if (it.node.kind !== "decision" && it.node.kind !== "end") t.real++;
        if (it.t === "branch") for (const a of it.arms) tally(a.seq, t);
      } else if (it.t === "fork") for (const a of it.arms) tally(a, t);
      else { tally(it.body, t); if (it.t === "try" || it.t === "fin") tally(it.lane.body, t); }
    }
    return t;
  };
  for (const c of candidates) {
    const file = c.ref.scope.file;
    deferred.clear(); pushed.clear();
    const wf: WfState = { handlers: [], handlerNodes: new Set(), handlerWrites: new Map(), honest: (file.temporal && !file.mixed) || !!explicit?.includes(c.name) };
    const ctx: Ctx = { scope: file.scope, inline: new Set([c.ref.fn]), inHelper: false, via: [], depth: 0, wf };
    if (c.ref.fn.body) prepassHandlers(c.ref.fn.body, { ...ctx, scope: newScope(file.scope) });
    const seq = bodySeq(c.ref, ctx, false);
    for (const h of wf.handlers) if (h.body) tally(h.body);
    const t = tally(seq);
    found.push({ name: c.name, ref: c.ref, file, entry: c.entry, seq, wf, real: t.real + wf.handlers.length, unknown: t.unknown });
  }
  // A workflow, or a helper some workflow calls?
  const top = new Set(found.filter((f) => f.real + f.unknown > 0 && !inlined.has(f.ref.fn)).map((f) => f.file));
  const isHelper = (f: Found) => inlined.has(f.ref.fn) && !startedAsChild.has(f.ref.fn) && (f.wf.higherOrder || !top.has(f.file));
  const listed = found.filter((f) => (f.real > 0 || (f.unknown > 0 && f.wf.honest)) && !isHelper(f));
  // Names: a second workflow of the same name is `name~2`. A test file never takes the bare name from a source file.
  const isTest = (f: Found) => /(^|\/)(tests?|__tests__|__mocks__|mocks?)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(f.file.rel);
  const usedNames = new Map<string, number>();
  const finalName = new Map<Found, string>();
  for (const f of [...listed.filter((x) => !isTest(x)), ...listed.filter(isTest)]) {
    const k = (usedNames.get(f.name) ?? 0) + 1;
    usedNames.set(f.name, k);
    finalName.set(f, k === 1 ? f.name : `${f.name}~${k}`);
    if (k > 1) diagnostics.push({ severity: "warning", message: `two workflows are named "${f.name}"; the one in ${f.file.rel} is listed as "${f.name}~${k}"`, file: f.file.rel });
  }
  let chosen = listed;
  if (explicit) {
    // A name as the output prints it (`order~2`), or the bare exported name; a named function is listed even with no step.
    chosen = [];
    for (const n of explicit) {
      const hits = listed.filter((f) => finalName.get(f) === n);
      const byBase = hits.length > 0 ? hits : listed.filter((f) => f.name === n);
      const any = byBase.length > 0 ? byBase : found.filter((f) => f.name === n).slice(0, 1);
      if (any.length === 0) diagnostics.push({ severity: "warning", message: `workflow "${n}" is not an exported function of the entry files` });
      for (const f of any) if (!chosen.includes(f)) { chosen.push(f); if (!finalName.has(f)) finalName.set(f, f.name); }
    }
  }
  for (const f of chosen) f.out = emit(finalName.get(f)!, f.ref.fn, f.seq, f.wf.handlers, titleOf(f.ref.fn));
  // Mermaid refuses a diagram over 50,000 characters unless its `maxTextSize` is raised. Say so before a renderer does.
  for (const f of chosen) {
    const size = toMermaid(f.out!).length;
    if (size > 45000) diagnostics.push({ severity: "warning", message: `${f.out!.name}: the Mermaid text is ${size} characters (${f.out!.nodes.length} nodes). Mermaid stops at 50,000 by default and will not draw it. Raise maxTextSize in the renderer, lower maxDepth in the config so deep helpers become one marked node each, or use the JSON output.`, file: f.file.rel });
  }
  if (!explicit) {
    // Not silent about what was skipped: functions in workflow modules with nothing to draw.
    const quiet = new Map<FileInfo, string[]>();
    for (const f of found) {
      if (listed.includes(f) || inlined.has(f.ref.fn) || !f.file.temporal || f.file.mixed || f.real + f.unknown > 0) continue;
      if (!(ts.getModifiers(f.ref.fn as ts.FunctionDeclaration) ?? []).some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) continue;
      quiet.set(f.file, [...(quiet.get(f.file) ?? []), f.name]);
    }
    // The pointer to adapters is given once per run, on the first of these.
    let hinted = false;
    for (const [file, names] of quiet) {
      diagnostics.push({ severity: "info", file: file.rel, message: `${file.rel}: ${names.length === 1 ? `${names[0]} is` : `${names.length} exported async functions (${clip(names.join(", "), 120)}) are`} not listed: no activity, child workflow, timer, wait or message was found in ${names.length === 1 ? "it" : "them"}.${hinted ? "" : " If the work runs through a wrapper or an SDK plugin, describe it with an adapter rule (docs/adapters.md)."}` });
      hinted = true;
    }
    if (listed.length === 0 && entryFiles.length > 0 && entryFiles.every((f) => !f.temporal) && candidates.length === 0) {
      diagnostics.push({ severity: "info", message: `no entry file imports ${TEMPORAL} or exports a function: nothing to read as a workflow. Pass the file the Worker's workflowsPath points at, or the directory that holds it.` });
    }
  }
  const workflows = chosen.map((f) => f.out!);
  return { irVersion: IR_VERSION, generator: GENERATOR, workflows, diagnostics };
}

/** One source string, no files. Relative imports resolve against `files` when given. */
export function analyseSource(source: string, opts: { fileName?: string; files?: Record<string, string>; workflows?: string[]; config?: StepsConfig; sites?: boolean } = {}): StepsIR {
  const fileName = normPath(opts.fileName ?? "/workflow.ts");
  const files = new Map<string, string>([[fileName, source]]);
  for (const [k, v] of Object.entries(opts.files ?? {})) files.set(normPath(k.startsWith("/") ? k : `${dirOf(fileName)}/${k}`), v);
  return analyseProject({
    entries: [fileName], root: dirOf(fileName), host: { readFile: (p) => files.get(p) },
    ...(opts.workflows ? { workflows: opts.workflows } : {}), ...(opts.config ? { config: opts.config } : {}), ...(opts.sites !== undefined ? { sites: opts.sites } : {}),
  });
}

// ─── AST utilities ─────────────────────────────────────────────────────────────

function skipParens(e: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  return e;
}

function unwrapExpr(e: ts.Expression): ts.Expression {
  for (;;) {
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
    else if (ts.isAwaitExpression(e)) e = e.expression;
    else return e;
  }
}

function flattenLogical(e: ts.Expression, kind: ts.SyntaxKind): ts.Expression[] {
  const u = unwrapExpr(e);
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === kind) return [...flattenLogical(u.left, kind), ...flattenLogical(u.right, kind)];
  return [e];
}

function joinLogical(parts: ts.Expression[]): ts.Expression {
  return parts.reduce((a, b) => ts.factory.createBinaryExpression(a, ts.SyntaxKind.AmpersandAmpersandToken, b));
}
