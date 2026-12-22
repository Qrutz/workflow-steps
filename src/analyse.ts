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
 *   - Anything that looks like a step but cannot be resolved statically (`acts[name]()`,
 *     an import that does not resolve) is an `unknown` node with a reason. Never a guess.
 *   - Labels: the call's `summary` option, else a ONE-line comment directly above the
 *     statement or trailing on its line (`// @step Label` works at any length), else
 *     derived from the identifier.
 *
 * Pure: source text in, a plain object out. Uses the TypeScript parser only (no type
 * checker, no program). File access goes through the `Host` the caller passes.
 */

import ts from "typescript";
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
}

interface RDraft { kind: RegionKind; subtype?: string; label: string; detail: string; loc: Loc; of?: string; /** A comment must not replace the label. */ fixedLabel?: boolean }

type Item =
  | { t: "node"; node: Draft; terminal?: boolean }
  | { t: "branch"; node: Draft; arms: Arm[] }
  | { t: "group"; c: RDraft; body: Seq; infinite?: boolean }
  | { t: "fork"; c: RDraft; arms: Seq[] }
  | { t: "try"; c: RDraft; body: Seq; lane: { c: RDraft; body: Seq } };

interface Seq { items: Item[]; ends: boolean; endsBy?: "return" | "throw" | "break" | "continue" }
interface Arm { id: string; label: string; seq: Seq; key: string }

type FnLike = ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression;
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
}

interface FnRef { fn: FnLike; scope: Scope; name: string }

type Binding =
  | { k: "fn"; ref: FnRef }
  | { k: "const"; expr: ts.Expression; scope: Scope }
  | { k: "local" }
  | { k: "ext"; module: string; name: string }
  | { k: "rel"; spec: string; name: string; from: FileInfo }
  | { k: "unresolved"; spec: string; name: string };

interface Scope {
  parent?: Scope;
  file: FileInfo;
  b: Map<string, Binding>;
  /** Variable → the step whose result it holds. */
  bound: Map<string, Draft>;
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
  | { t: "local" };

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
  wf: WfState;
}

interface WfState {
  handlers: HandlerDraft[];
  handlerNodes: Set<ts.Node>;
  handlerWrites: Map<string, Message[]>;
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
  const maxDepth = config.maxDepth ?? 8;
  const withSites = opts.sites !== false;
  const entries = opts.entries.map(normPath);
  const root = opts.root ? normPath(opts.root) : commonDir(entries);
  const diagnostics: Diagnostic[] = [];
  const files = new Map<string, FileInfo | null>();
  /** Functions some workflow inlined: exported helpers, not workflows of their own. */
  const inlined = new Set<ts.Node>();

  const lineOf = (n: ts.Node, pos: number) => n.getSourceFile().getLineAndCharacterOfPosition(pos).line + 1;
  const fileOf = (n: ts.Node): string => relTo(root, normPath(n.getSourceFile().fileName));
  const locOf = (n: ts.Node): Loc => ({ file: fileOf(n), line: lineOf(n, n.getStart()), endLine: lineOf(n, n.getEnd()) });
  const text = (n: ts.Node) => n.getText();

  // ── Files, imports, exports ──
  function loadFile(path: string): FileInfo | null {
    const known = files.get(path);
    if (known !== undefined) return known;
    const source = opts.host.readFile(path);
    if (source === undefined) { files.set(path, null); return null; }
    const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, path.endsWith(".tsx") || path.endsWith(".jsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const info: FileInfo = { path, rel: relTo(root, path), sf, scope: undefined as unknown as Scope, exports: new Map(), stars: [] };
    info.scope = { file: info, b: new Map(), bound: new Map() };
    files.set(path, info);
    const isExport = (st: ts.Statement) => ts.canHaveModifiers(st) && (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const isDefault = (st: ts.Statement) => ts.canHaveModifiers(st) && (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
        if (st.importClause?.isTypeOnly) continue;
        const spec = st.moduleSpecifier.text;
        const bind = (local: string, name: string) => {
          const relative = spec.startsWith(".") || spec.startsWith("/") || (opts.host.resolveModule?.(spec, path) !== undefined);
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
      if (ts.isVariableStatement(st) && isExport(st)) {
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name)) info.exports.set(d.name.text, { local: d.name.text });
          else if (ts.isObjectBindingPattern(d.name)) for (const el of d.name.elements) if (ts.isIdentifier(el.name)) info.exports.set(el.name.text, { local: el.name.text });
        }
      }
      if (ts.isExportAssignment(st) && !st.isExportEquals && ts.isIdentifier(st.expression)) info.exports.set("default", { local: st.expression.text });
    }
    collectDecls(sf.statements, info.scope);
    return info;
  }

  function resolveSpec(spec: string, from: string): FileInfo | null {
    const tryPaths: string[] = [];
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

  function exportOf(file: FileInfo, name: string, depth = 0): Binding | undefined {
    if (depth > 12) return undefined;
    const e = file.exports.get(name);
    if (e && "local" in e) return follow(file.scope.b.get(e.local), depth + 1);
    if (e) {
      const target = resolveSpec(e.from, file.path);
      return target ? exportOf(target, e.name, depth + 1) : { k: "unresolved", spec: e.from, name: e.name };
    }
    for (const spec of file.stars) {
      const target = resolveSpec(spec, file.path);
      const b = target ? exportOf(target, name, depth + 1) : undefined;
      if (b) return b;
    }
    return undefined;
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
  const newScope = (parent: Scope): Scope => ({ parent, file: parent.file, b: new Map(), bound: new Map() });

  // ── Declarations ──
  function collectDecls(stmts: readonly ts.Statement[], scope: Scope) {
    for (const st of stmts) {
      if (ts.isFunctionDeclaration(st) && st.name && st.body) scope.b.set(st.name.text, { k: "fn", ref: { fn: st, scope, name: st.name.text } });
      if (!ts.isVariableStatement(st)) continue;
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) {
          if (!d.initializer) { scope.b.set(d.name.text, { k: "local" }); continue; }
          const init = unwrapExpr(d.initializer);
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) scope.b.set(d.name.text, { k: "fn", ref: { fn: init, scope, name: d.name.text } });
          else scope.b.set(d.name.text, { k: "const", expr: init, scope });
        } else if (ts.isObjectBindingPattern(d.name)) {
          const init = d.initializer ? unwrapExpr(d.initializer) : undefined;
          for (const el of d.name.elements) {
            if (!ts.isIdentifier(el.name)) continue;
            const prop = el.propertyName && (ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName)) ? el.propertyName.text : el.name.text;
            // Decided lazily: the initialiser may be a proxy declared further down.
            scope.b.set(el.name.text, init && !el.dotDotDotToken ? { k: "const", expr: memberOf(init, prop), scope } : { k: "local" });
          }
        } else if (ts.isArrayBindingPattern(d.name)) {
          for (const el of d.name.elements) if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) scope.b.set(el.name.text, { k: "local" });
        }
      }
    }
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
        case "local": return { root: { t: "local" }, segs: [] };
        case "const": return classifyValue(chainOf(b.expr, b.scope, depth + 1), b.scope) ?? { root: { t: "local" }, segs: [] };
      }
    }
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
      const r = chainOf(e.expression, scope, depth + 1);
      if (!r) return null;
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
      return classifyValue(called(r, e.arguments ?? []), scope);
    }
    return null;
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
    if (ts.isCallExpression(e)) {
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
    const v = value ? valueOf(value, scope) : "";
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
  function firstLineEnd(st: ts.Node): number {
    const start = st.getStart();
    const full = st.getSourceFile().getFullText();
    const nl = full.indexOf("\n", start);
    const lineEnd = nl < 0 ? full.length : nl;
    // Position just before a trailing `//` on that line, so the scanner finds it.
    const slash = full.slice(start, lineEnd).indexOf("//");
    if (slash < 0) return lineEnd;
    let p = start + slash;
    while (p > start && /\s/.test(full[p - 1]!)) p--;
    return p;
  }
  function cleanComment(raw: string): string | null {
    if (raw.startsWith("/*")) {
      if (/\n/.test(raw)) return null;
      raw = raw.replace(/^\/\*\*?|\*\/$/g, "");
    } else raw = raw.replace(/^\/\/+/, "");
    const s = raw.trim();
    const step = /^@step\s+(.+)$/.exec(s);
    if (step) return step[1]!.trim();
    if (!s || /[─━]|={3,}/.test(s) || s.length > 60) return null;
    if (/^(eslint|@ts-|prettier|TODO|FIXME|NOTE\b|istanbul|c8|biome)/i.test(s)) return null;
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
        const d = durationOf(a[0], scope) ?? "a while";
        const ms = msOf(a[0], scope);
        return step("timer", "timer", summary ?? `Wait ${d.replace(/^up to /, "")}`, "durable timer", {
          callee: "sleep", ...(ms !== null ? { durationMs: ms } : {}), ...(summary ? { summary, labelSource: "summary" as const, explicit: true } : {}),
        });
      }
      case "condition": {
        const pred = a[0];
        if (!pred) return null;
        const pc = chainOf(pred, scope);
        if (isT(pc, "allHandlersFinished")) return { t: "quiet" };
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
        const wt = a[0] ? staticString(a[0], scope) ?? templateText(a[0], scope) ?? childTypeName(a[0], scope) : null;
        const isStatic = a[0] ? staticString(a[0], scope) !== null || ts.isIdentifier(unwrapExpr(a[0])) : false;
        const exp = wt ? wt.split(".").pop() ?? wt : "child workflow";
        const summary = summaryOf(a[1], scope);
        return step("child", wt && isStatic ? `child:${wt}` : "child", summary ?? `${fn === "startChild" ? "Start" : "Run"} ${words(exp)}`, `child workflow ${clip(wt ?? "chosen at run time", 60)}`, {
          subtype: fn === "startChild" ? "start" : "execute", callee: fn, ...(wt && isStatic ? { name: wt } : {}),
          ...(summary ? { summary, labelSource: "summary" as const, explicit: true } : {}),
        });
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
      if ((k.t === "group" || k.t === "try") && (d.t === "group" || d.t === "try")) absorbSites(k.body, d.body);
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
      else { impure(it.body); if (it.t === "try") impure(it.lane.body); }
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
  function walkExpr(e: ts.Expression | undefined, anchor: ts.Node, ctx: Ctx): Item[] {
    if (!e) return [];
    // `await done` on a Trigger is a wait.
    const awaited = ts.isAwaitExpression(skipParens(e));
    e = unwrapExpr(e);
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return [];
    if (awaited && ts.isIdentifier(e)) { const t = triggerWait(e, anchor, ctx); if (t) return [t]; }
    if (ts.isConditionalExpression(e)) {
      const c = walkExpr(e.condition, anchor, ctx);
      const a = walkExpr(e.whenTrue, anchor, ctx);
      const b = walkExpr(e.whenFalse, anchor, ctx);
      if (a.length === 0 && b.length === 0) return c;
      const d: Draft = { kind: "decision", key: "decision", subtype: "if", label: questionLabel(e.condition, ctx.scope), labelSource: "derived", detail: conditionText(e.condition, ctx.scope), loc: locOf(e) };
      return [...c, makeBranch(d, [
        { id: "yes", label: "yes", seq: { items: a, ends: false }, key: text(e.whenTrue) },
        { id: "no", label: "no", seq: { items: b, ends: false }, key: text(e.whenFalse) },
      ])];
    }
    if (ts.isCallExpression(e)) return walkCall(e, anchor, ctx);
    const out: Item[] = [];
    ts.forEachChild(e, (child) => {
      if (ts.isExpression(child)) out.push(...walkExpr(child, anchor, ctx));
      else if (ts.isTemplateSpan(child) || ts.isSpreadAssignment(child) || ts.isPropertyAssignment(child) || ts.isShorthandPropertyAssignment(child)) {
        ts.forEachChild(child, (cc) => { if (ts.isExpression(cc)) out.push(...walkExpr(cc, anchor, ctx)); });
      }
    });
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

  function walkCall(call: ts.CallExpression, anchor: ts.Node, ctx: Ctx): Item[] {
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

    // Promise.all / allSettled / race / any
    const promise = chain && chain.root.t === "ext" && chain.root.module === null && /^Promise\.(all|allSettled|race|any)$/.test(pathOf(chain).join(".")) ? pathOf(chain)[1]! : null;
    if (promise && call.arguments[0]) {
      let arg = unwrapExpr(call.arguments[0]);
      const race = promise === "race" || promise === "any";
      // `const workers = Array.from(..); await Promise.all(workers)`: read through the name.
      if (ts.isIdentifier(arg)) { const c = lookupConst(arg.text, ctx.scope); if (c) arg = unwrapExpr(c); }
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
          const t = ts.isIdentifier(unwrapExpr(el)) ? triggerWait(unwrapExpr(el) as ts.Identifier, anchor, ctx) : null;
          return { items: t ? [t] : walkExpr(el, anchor, ctx), ends: false } as Seq;
        }).filter((s) => s.items.length > 0);
        if (arms.length <= 1) return arms[0]?.items ?? [];
        return [{ t: "fork", c: { kind: race ? "race" : "parallel", label: race ? "First to finish" : "In parallel", detail: `${arms.length} branches`, loc: locOf(anchor) }, arms }];
      }
      if (ts.isCallExpression(arg) && ts.isPropertyAccessExpression(arg.expression) && arg.expression.name.text === "map" && arg.arguments[0]) {
        const fn = unwrapExpr(arg.arguments[0]);
        const body = callbackSeq(arg.arguments[0], ctx) ?? { items: [], ends: false };
        if (body.items.length === 0) return [];
        const coll = nameOf(arg.expression.expression, ctx.scope);
        // A map whose whole body is one child-result wait is one node.
        if (body.items.length === 1 && body.items[0]!.t === "node" && body.items[0]!.node.callee === "result") {
          const n = body.items[0]!.node;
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
      if (scopeKind === "nonCancellable" && ctx.inCatch) return body.items;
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
        const body = bodySeq({ fn, scope: ctx.scope, name: "" }, ctx, true);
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

    // A helper: inline its steps.
    const helper = chain && chain.root.t === "fn" && chain.segs.length === 0 ? chain.root.ref : undefined;
    if (helper && !ctx.inline.has(helper.fn)) {
      if (ctx.depth >= maxDepth) {
        if (!fnHasStep(helper, ctx)) return argItems;
        const node: Draft = { kind: "unknown", key: "unknown", label: cap(words(helper.name)), labelSource: "derived", detail: `helper calls nested deeper than ${maxDepth}`, unknown: { code: "depth-limit", message: `helper calls are followed ${maxDepth} levels deep; this one is deeper` }, loc: locOf(anchor), callee: `helper:${helper.name}` };
        return [...argItems, sited({ t: "node", node }, call, ctx)];
      }
      inlined.add(helper.fn);
      const via = [...ctx.via, { file: fileOf(call), pos: call.getStart(), end: call.getEnd(), fnPos: helper.fn.getStart() }];
      const inner = bodySeq(helper, { ...ctx, inline: new Set([...ctx.inline, helper.fn]), via, depth: ctx.depth + 1, inCatch: false }, true);
      // Several steps from one helper are one named group where it was called, so two
      // calls of it (reserve, restore) read as two things. The name is the helper's; a
      // comment at the call site replaces it (walkStmt). One step needs no frame.
      if (inner.items.length > 1) {
        return [...argItems, { t: "group", c: { kind: "group", label: cap(words(helper.name)), detail: "", loc: locOf(anchor) }, body: { items: inner.items, ends: false } }];
      }
      return [...argItems, ...inner.items];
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

    // Anything else: the callee chain may hold a step (`x.then(..)`), callbacks run.
    const calleeItems = ts.isPropertyAccessExpression(callee) ? walkExpr(callee.expression, anchor, ctx) : [];
    const cbItems: Item[] = [];
    for (const a of call.arguments) {
      const cb = callbackSeq(a, ctx);
      if (cb) cbItems.push(...cb.items);
    }
    return [...calleeItems, ...argItems, ...cbItems];
  }

  /** Does a helper hold a step anywhere below it? Used only at the depth limit. */
  function fnHasStep(h: FnRef, ctx: Ctx): boolean {
    let found = false;
    const scope = newScope(h.scope);
    const visit = (x: ts.Node) => {
      if (found) return;
      if (ts.isCallExpression(x)) { const s = specOf(x, { ...ctx, scope }); if (s && s.t !== "quiet" && s.t !== "wrapper") { found = true; return; } }
      ts.forEachChild(x, visit);
    };
    if (h.fn.body) visit(h.fn.body);
    return found;
  }

  function bodySeq(ref: FnRef, ctx: Ctx, helper: boolean): Seq {
    const fn = ref.fn;
    const scope = newScope(ref.scope);
    for (const p of fn.parameters) bindLocal(p.name, scope);
    const c: Ctx = { ...ctx, scope, inHelper: helper || ctx.inHelper };
    if (!fn.body) return { items: [], ends: false };
    if (ts.isBlock(fn.body)) {
      const s = walkBlock(fn.body.statements, c);
      // A helper's return ends the helper, not the run.
      return helper ? { items: s.items, ends: s.endsBy === "throw" } : s;
    }
    return { items: walkExpr(fn.body as ts.Expression, fn.body, c), ends: false };
  }
  function bindLocal(name: ts.BindingName, scope: Scope): void {
    if (ts.isIdentifier(name)) { scope.b.set(name.text, { k: "local" }); return; }
    for (const el of name.elements) if (ts.isBindingElement(el)) bindLocal(el.name, scope);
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

      const r = walkStmt(st, ctx, items);
      if (r.ends) return { items: trimSkips(items), ends: true, endsBy: r.endsBy };
    }
    return { items: trimSkips(items), ends: false };
  }

  /** A `continue`/`break` guard with no step after it in its block decides nothing. */
  function trimSkips(items: Item[]): Item[] {
    const skipOnly = (it: Item) => it.t === "branch" && it.node.kind === "decision"
      && it.arms.every((a) => a.seq.items.every((x) => x.t === "node" && x.node.kind === "end" && (x.node.label === "Skip" || x.node.label === "Exit loop")));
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
          if (x.t === "node" && !x.node.explicit && !x.node.noComment && x.node.kind !== "end") { x.node.label = l; x.node.labelSource = "comment"; }
          else if (x.t === "branch" && x.node.kind === "decision") { x.node.label = l; x.node.labelSource = "comment"; }
          else if ((x.t === "group" || x.t === "fork") && !x.c.fixedLabel) x.c.label = l;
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
        xs.push(...got);
        const lastNode = got[got.length - 1];
        if (ts.isIdentifier(d.name) && lastNode && lastNode.t === "node") ctx.scope.bound.set(d.name.text, lastNode.node);
      }
      push(xs);
      return { ends: false };
    }

    if (ts.isExpressionStatement(st)) {
      const got = walkExpr(st.expression, st, ctx);
      const ex = unwrapExpr(st.expression);
      if (ts.isBinaryExpression(ex) && ex.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(ex.left)) {
        const ln = got[got.length - 1];
        if (ln && ln.t === "node") ctx.scope.bound.set(ex.left.text, ln.node);
      }
      push(got);
      const term = got.some((g) => g.t === "node" && g.terminal);
      return term ? { ends: true, endsBy: "return" } : { ends: false };
    }

    if (ts.isReturnStatement(st)) {
      const got = walkExpr(st.expression, st, ctx);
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
      const pre = ts.isForOfStatement(st) || ts.isForInStatement(st) ? walkExpr(st.expression, st, ctx) : ts.isWhileStatement(st) || ts.isDoStatement(st) ? walkExpr(st.expression, st, ctx) : [];
      const body = walkBlock(bodyStmts, { ...ctx, scope: inner });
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
      push([...pre, { t: "group", c: { kind: "loop", subtype, label, detail, loc: locOf(st) }, body: { items: body.items, ends: false }, infinite }]);
      return { ends: false };
    }

    if (ts.isTryStatement(st)) {
      const t = walkBlock(st.tryBlock.statements, { ...ctx, scope: newScope(ctx.scope) });
      const catchScope = newScope(ctx.scope);
      if (st.catchClause?.variableDeclaration) bindLocal(st.catchClause.variableDeclaration.name, catchScope);
      const onStop = !!st.catchClause && catchesOnlyCancellation(st.catchClause);
      const c = walkBlock(st.catchClause?.block.statements ?? [], { ...ctx, scope: catchScope, inCatch: onStop });
      const f = st.finallyBlock ? walkBlock(st.finallyBlock.statements, { ...ctx, scope: newScope(ctx.scope), inCatch: false }) : { items: [], ends: false };
      if (c.items.length > 0) {
        const catchText = st.catchClause ? text(st.catchClause) : "";
        const single = t.items.length === 1 && t.items[0]!.t === "node" && !onStop;
        if (single) {
          const n = (t.items[0] as { node: Draft }).node;
          items.push(makeBranch(n, [
            { id: "ok", label: "ok", seq: { items: [], ends: false }, key: "" },
            { id: "error", label: "on error", seq: c, key: catchText },
          ]));
        } else if (t.items.length === 0) {
          items.push(...c.items);
        } else {
          items.push({
            t: "try",
            c: { kind: "try", label: onStop ? "Undone if cancelled" : "Compensated on failure", detail: "the steps the catch block guards", loc: locOf(st.tryBlock) },
            body: { items: t.items, ends: false },
            lane: {
              c: { kind: "compensation", subtype: onStop ? "on-cancel" : "on-error", label: onStop ? "If the run is cancelled" : "If a step fails", detail: onStop ? "compensation, runs even when cancelled" : "the catch block", loc: locOf(st.catchClause!) },
              body: c,
            },
          });
        }
      } else items.push(...t.items);
      items.push(...f.items);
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
    if (ctx.inHelper && s.endsBy === "return") return false;
    return true;
  }

  function endNode(by: Seq["endsBy"], loc: Loc): Item {
    const label = by === "break" ? "Exit loop" : by === "continue" ? "Skip" : by === "throw" ? "Fail" : "End";
    const subtype = by === "break" ? "break" : by === "continue" ? "continue" : by === "throw" ? "fail" : "return";
    return { t: "node", node: { kind: "end", key: "end", subtype, label, labelSource: "derived", detail: "", loc }, terminal: by !== "break" && by !== "continue" };
  }

  function armSeq(s: Seq, loc: Loc, ctx: Ctx, throwsShow = false): Seq {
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

    if (hasStep(cond, ctx)) pre.push(...walkExpr(cond, st, ctx));

    const thenSeq = walkBlock(stmtsOf(st.thenStatement), childCtx(ctx));
    const elseSeq = st.elseStatement ? walkBlock(stmtsOf(st.elseStatement), childCtx(ctx)) : { items: [], ends: false };
    // Fold into the step just before: `const ok = await condition(.., timeout); if (!ok) ..`
    let neg = false;
    let probe = unwrapExpr(cond);
    while (ts.isPrefixUnaryExpression(probe) && probe.operator === ts.SyntaxKind.ExclamationToken) { neg = !neg; probe = unwrapExpr(probe.operand); }
    let via: string | null = null;
    if (ts.isPropertyAccessExpression(probe) && ts.isIdentifier(unwrapExpr(probe.expression))) { via = probe.name.text; probe = unwrapExpr(probe.expression); }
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
      { id: "no", label: "no", seq: armSeq(elseSeq, st.elseStatement ? locOf(st.elseStatement) : locOf(st), ctx), key: st.elseStatement ? text(st.elseStatement) : "" },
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
      const s = walkBlock(c.stmts, childCtx(ctx));
      return { id: `case${k}`, label: c.label, seq: armSeq(s, node.loc, ctx), key: c.stmts.map((x) => text(x)).join("\n") };
    });
    if (fromIfs && !cases.some((c) => /^(else|default)$/.test(c.label))) arms.push({ id: "else", label: "else", seq: { items: [], ends: false }, key: "" });
    if (arms.every((a) => !armMatters(a.seq, ctx))) return [];
    return [makeBranch(node, arms)];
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
    const first = body.find((l) => l.length > 0 && !l.startsWith("@"));
    if (!first || /[─━═]{2,}/.test(first)) return undefined;
    const sentence = first.split(/(?<=[.!?])\s/)[0]!.replace(/[.:;,]+$/, "").trim();
    return sentence ? clip(cap(sentence), 72) : undefined;
  }

  // ── Emit: the walk's tree as flat nodes, regions and edges, with stable ids ──
  function emit(name: string, fn: FnLike, seq: Seq, handlers: HandlerDraft[], title: string | undefined): Workflow {
    const nodes: StepNode[] = [];
    const regions: Region[] = [];
    const edges: Edge[] = [];
    const body: string[] = [];
    const counts = new Map<string, number>();
    const take = (base: string): string => { const n = (counts.get(base) ?? 0) + 1; counts.set(base, n); return `${base}#${n}`; };
    type Port = { node: string; arm?: string; label?: string };
    const seen = new Set<string>();
    const connect = (from: Port[], to: Port[], kind: Edge["kind"] = "flow") => {
      for (const f of from) for (const t of to) {
        const id = `${f.node}->${t.node}${f.arm ? `:${f.arm}` : ""}`;
        if (seen.has(id)) continue;
        seen.add(id);
        edges.push({ id, from: f.node, to: t.node, ...(f.arm ? { arm: f.arm } : {}), ...(f.label ? { label: f.label } : {}), kind });
      }
    };
    const lanes: Array<{ c: RDraft; body: Seq; parent?: string; of: string }> = [];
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

    interface Box { any: boolean; entries: Port[]; exits: Port[]; breaks: Port[] }

    function layItem(it: Item, parent?: string): Box {
      if (it.t === "node") {
        const n = addNode(it.node, parent);
        const isEnd = it.node.kind === "end";
        const isBreak = isEnd && it.node.label === "Exit loop";
        if (it.node.kind === "continue-as-new") connect([{ node: n.id }], [{ node: startId }], "loop-back");
        return { any: true, entries: [{ node: n.id }], exits: it.terminal || isEnd ? [] : [{ node: n.id }], breaks: isBreak ? [{ node: n.id }] : [] };
      }
      if (it.t === "branch") {
        const n = addNode(it.node, parent);
        n.arms = it.arms.map((a) => ({ id: a.id, label: a.label }));
        const exits: Port[] = [];
        const breaks: Port[] = [];
        for (const a of it.arms) if (a.seq.items.length === 0 && !a.seq.ends) exits.push({ node: n.id, arm: a.id, label: a.label });
        for (const a of it.arms) {
          if (a.seq.items.length === 0) continue;
          const rid = `${n.id}:${a.id}`;
          addRegion({ kind: "arm", label: a.label, detail: "", loc: it.node.loc, of: n.id }, rid, parent, false);
          n.arms.find((x) => x.id === a.id)!.region = rid;
          const b = laySeq(a.seq, rid);
          connect([{ node: n.id, arm: a.id, label: a.label }], b.entries);
          exits.push(...b.exits);
          breaks.push(...b.breaks);
        }
        return { any: true, entries: [{ node: n.id }], exits, breaks };
      }
      if (it.t === "group") {
        const id = take(`${parent ?? name}/${it.c.kind}`);
        addRegion(it.c, id, parent, true);
        const b = laySeq(it.body, id);
        if (it.c.kind === "loop") return { any: b.any, entries: b.entries, exits: it.infinite ? b.breaks : [...b.exits, ...b.breaks], breaks: [] };
        return { any: b.any, entries: b.entries, exits: b.exits, breaks: b.breaks };
      }
      if (it.t === "fork") {
        const id = take(`${parent ?? name}/${it.c.kind}`);
        addRegion(it.c, id, parent, true);
        const entries: Port[] = [];
        const exits: Port[] = [];
        const breaks: Port[] = [];
        it.arms.forEach((a, i) => {
          const rid = `${id}:${i + 1}`;
          addRegion({ kind: "arm", label: `branch ${i + 1}`, detail: "", loc: it.c.loc, of: id }, rid, id, true);
          const b = laySeq(a, rid);
          entries.push(...b.entries); exits.push(...b.exits); breaks.push(...b.breaks);
        });
        return { any: true, entries, exits, breaks };
      }
      // try: the guarded steps in place, the compensation as a lane after the flow.
      const id = take(`${parent ?? name}/try`);
      addRegion(it.c, id, parent, true);
      const b = laySeq(it.body, id);
      lanes.push({ c: it.lane.c, body: it.lane.body, ...(parent ? { parent } : {}), of: id });
      return b;
    }

    function laySeq(s: Seq, parent?: string): Box {
      let entries: Port[] | null = null;
      let prev: Port[] | null = null;
      const breaks: Port[] = [];
      let any = false;
      for (const it of s.items) {
        const b = layItem(it, parent);
        if (!b.any && b.entries.length === 0) continue;
        if (prev) connect(prev, b.entries);
        if (!entries) entries = b.entries;
        prev = b.exits;
        breaks.push(...b.breaks);
        any = true;
      }
      // A sequence that returns or throws hands nothing on.
      return { any, entries: entries ?? [], exits: s.ends ? [] : prev ?? [], breaks };
    }

    const startId = `${name}/start`;
    nodes.push({ id: startId, kind: "start", label: "Start", labelSource: "derived", detail: name, loc: locOf(fn) });
    body.push(startId);
    const main = laySeq(seq);
    connect([{ node: startId }], main.entries);
    // Compensation lanes, in the order their try was met. A lane may hold a try of its own.
    for (let i = 0; i < lanes.length; i++) {
      const lane = lanes[i]!;
      const id = take(`${lane.parent ?? name}/compensation`);
      addRegion({ ...lane.c, of: lane.of }, id, lane.parent, true);
      laySeq(lane.body, id);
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
          laySeq(lane.body, lid);
        }
        named = name;
        entry.region = rid;
      }
      outHandlers.push(entry);
    }
    // Edges in reading order: by where they leave from, then where they go.
    const at = new Map(nodes.map((x, i) => [x.id, i]));
    edges.sort((x, y) => (at.get(x.from)! - at.get(y.from)!) || (at.get(x.to)! - at.get(y.to)!));
    return { name, ...(title ? { title } : {}), loc: locOf(fn), body, nodes, regions, edges, handlers: outHandlers };
  }

  // ── Workflows ──
  const explicit = opts.workflows && opts.workflows.length > 0 ? opts.workflows : null;
  interface Found { name: string; fn: FnLike; file: FileInfo; wf?: Workflow; steps?: number }
  const found: Found[] = [];
  for (const entry of entries) {
    const file = loadFile(entry);
    if (!file) { diagnostics.push({ severity: "warning", message: `could not read ${relTo(root, entry)}`, file: relTo(root, entry) }); continue; }
    for (const [exported, ref] of file.exports) {
      if (!("local" in ref)) continue;
      const b = file.scope.b.get(ref.local);
      if (!b || b.k !== "fn") continue;
      const isAsync = (ts.getModifiers(b.ref.fn as ts.FunctionDeclaration) ?? []).some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
      const name = exported === "default" ? ref.local : exported;
      if (explicit ? !explicit.includes(name) : !isAsync) continue;
      if (found.some((f) => f.fn === b.ref.fn)) continue;
      found.push({ name, fn: b.ref.fn, file });
    }
  }
  if (explicit) {
    found.sort((a, b) => explicit.indexOf(a.name) - explicit.indexOf(b.name));
    for (const n of explicit) if (!found.some((f) => f.name === n)) diagnostics.push({ severity: "warning", message: `workflow "${n}" is not an exported function of the entry files` });
  }
  const usedNames = new Map<string, number>();
  for (const f of found) {
    const k = (usedNames.get(f.name) ?? 0) + 1;
    usedNames.set(f.name, k);
    const name = k === 1 ? f.name : `${f.name}~${k}`;
    if (k > 1) diagnostics.push({ severity: "warning", message: `two workflows are named "${f.name}"; the one in ${f.file.rel} is listed as "${name}"`, file: f.file.rel });
    const wf: WfState = { handlers: [], handlerNodes: new Set(), handlerWrites: new Map() };
    const ctx: Ctx = { scope: f.file.scope, inline: new Set([f.fn]), inHelper: false, via: [], depth: 0, wf };
    const ref: FnRef = { fn: f.fn, scope: f.file.scope, name: f.name };
    if (f.fn.body) prepassHandlers(f.fn.body, { ...ctx, scope: newScope(f.file.scope) });
    const seq = bodySeq(ref, ctx, false);
    f.wf = emit(name, f.fn, seq, wf.handlers, titleOf(f.fn));
    f.steps = f.wf.nodes.length - 1 + wf.handlers.length;
  }
  // By convention an exported async function is a workflow. One that holds no step (an
  // activity, a utility) or that another workflow inlined (a helper) is not.
  const workflows = found.filter((f) => f.wf && (explicit || (f.steps! > 0 && !inlined.has(f.fn)))).map((f) => f.wf!);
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
