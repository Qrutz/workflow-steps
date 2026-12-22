/**
 * Two step graphs compared: what a pull request did to each workflow, as data and as
 * sentences a reviewer can read.
 *
 * Steps are paired by what they are and where they sit, never by id. Ids count calls
 * (`activity:ship#2`), so one inserted call renumbers every later call of that name;
 * pairing by id would report a cascade. Each workflow is read as a tree (the main line,
 * arms, regions, handlers) and the two trees are aligned top down, list by list, with a
 * weighted longest common subsequence. What is left over on both sides is then paired
 * only when exactly one candidate exists, and reported as a move. Anything else is
 * reported as removed and added. Source positions are ignored.
 */

import type { Handler, Region, StepNode, StepsIR, Workflow } from "./ir.js";
import { durationText } from "./text.js";

// ─── The result ──────────────────────────────────────────────────────────────────

export interface ItemRef { id: string; what: "node" | "region"; kind: string; subtype?: string; label: string; name?: string }

/** One enclosing container. `text` is how sentences name it: `the "yes" arm of "Gift set?"`. */
export interface ContainerRef { id: string; kind: string; label: string; of?: ItemRef; text: string }

export interface Place {
  /** The enclosing containers, outermost first. Empty on the main line. */
  inside: ContainerRef[];
  /** The sibling just before it. Absent when it is the first in its container. */
  after?: ItemRef;
}

export interface FieldChange { field: string; before: unknown; after: unknown }

export type ChangeType = "added" | "removed" | "moved" | "replaced" | "changed" | "handler-added" | "handler-removed";

export interface Change {
  type: ChangeType;
  /** The step or region. The after side, except for `removed` and `handler-removed`. */
  item: ItemRef;
  /** `moved`, `changed`: the same item before. `replaced`: what stood there before. */
  was?: ItemRef;
  /** `moved`: the steps that moved with it, from the same place to the same place. */
  also?: ItemRef[];
  /** Where it is now. For `removed`, where it was. */
  where?: Place;
  /** `moved`: where it was. */
  from?: Place;
  /** `added`, `removed`: the steps inside a branch or region that came or went with it. */
  contains?: ItemRef[];
  /** `changed`: field by field. */
  fields?: FieldChange[];
  /** `changed`: only a label or summary differs. */
  cosmetic?: true;
  /**
   * Set when the change alters the sequence of commands the workflow sends.
   * `gated`: it sits behind a `patched()` version gate, named in `patch`.
   * `one-arm`: the old steps sit unchanged in one arm of a new branch, so a run that takes
   * that arm sends the same commands as before, and a run that takes another arm does not.
   */
  replay?: "ungated" | "gated" | "one-arm";
  patch?: { id: string; new: boolean };
  /** The change as one sentence. */
  text: string;
  /** The same sentence for Markdown: labels are code spans, so a label cannot inject markup or mention anyone. */
  markdown: string;
}

export interface WorkflowDiff {
  name: string;
  status: "added" | "removed" | "renamed" | "changed";
  /** `renamed`: the name before. */
  renamedFrom?: string;
  file: { before?: string; after?: string };
  /** Steps in the workflow after the change (before it, for `removed`). Branches and exits are not counted. */
  steps: number;
  /** Most important first: steps added, removed, moved or replaced, then handlers, then changed steps, then labels. */
  changes: Change[];
  /** How many changes alter the command sequence, and how many of those are behind a version gate. */
  replay: { affected: number; gated: number; oneArm: number; patches: Array<{ id: string; new: boolean }> };
}

export interface IRDiff {
  same: boolean;
  summary: { changed: number; added: number; removed: number; renamed: number; unchanged: number };
  /** Workflows that differ. Unchanged ones are counted in `summary` and not listed. */
  workflows: WorkflowDiff[];
}

// ─── A workflow as a tree ────────────────────────────────────────────────────────

/** A node or a region, with the lists of items inside it: one per arm, or the region's children. */
export interface T {
  what: "node" | "region";
  side: "before" | "after";
  n?: StepNode;
  r?: Region;
  id: string;
  kind: string;
  label: string;
  /** Two items can be paired only when this is equal. */
  key: string;
  named: boolean;
  lists: List[];
  up: List;
  /** Everything about the item and what it holds, ids and positions aside. */
  hash: string;
  own: string;
  /** Keys of everything inside, counted. */
  bag: Map<string, number>;
  size: number;
  /** The same item on the other side. */
  twin?: T;
  /** Paired, but not where the alignment expected it. */
  moved?: boolean;
  /** Moved only in that a `try` or a scope was put around it or taken away: it still runs at the same point. */
  inPlace?: boolean;
  /** Moved, unchanged and with everything that stood beside it, into one arm of a new branch. */
  keptInArm?: boolean;
  /** Not paired, and the only thing that changed at this position: what replaced it, or what it replaced. */
  swap?: T;
}

export interface List { items: T[]; owner?: T; arm?: { id: string; label: string }; handler?: Handler; twin?: List }

export interface Tree { wf: Workflow; main: List; handlers: Array<{ key: string; h: Handler; list: List }>; hash: string }

/** Nodes that make the workflow send a command. Adding, removing or moving one changes what replay expects. */
const sendsCommand = (n: StepNode): boolean =>
  n.kind === "activity" || n.kind === "child" || n.kind === "timer" || n.kind === "signal" || n.kind === "continue-as-new" || n.kind === "unknown" || (n.kind === "wait" && n.timeout === true);
/** What a reviewer counts as a step when a whole branch comes or goes. */
const isStep = (t: T): boolean => t.what === "node" && t.kind !== "decision" && t.kind !== "end" && t.kind !== "start";

export function buildTree(wf: Workflow, side: "before" | "after" = "after"): Tree {
  const nodes = new Map(wf.nodes.map((n) => [n.id, n]));
  const regions = new Map(wf.regions.map((r) => [r.id, r]));
  const list = (ids: string[], init: Omit<List, "items">): List => {
    const l: List = { ...init, items: [] };
    for (const id of ids) { const t = make(id, l); if (t) l.items.push(t); }
    return l;
  };
  const make = (id: string, up: List): T | undefined => {
    const n = nodes.get(id);
    const r = n ? undefined : regions.get(id);
    if (!n && !r) return undefined;
    const t = { what: n ? "node" : "region", side, id, kind: (n ?? r)!.kind, label: (n ?? r)!.label, up, lists: [] as List[] } as T;
    if (n) {
      t.n = n;
      t.named = n.name !== undefined;
      t.key = t.named ? `${n.kind}:${n.name}` : n.kind;
      // The start node's detail is the workflow name, and a fork arm's label is its position: neither is content.
      t.own = JSON.stringify([n.kind, n.subtype, n.label, n.kind === "start" ? "" : n.detail, n.name, n.summary, n.durationMs, n.timeout, (n.arms ?? []).map((a) => a.label), n.waitsFor, n.unknown]);
      t.lists = (n.arms ?? []).map((arm) => list(arm.region ? regions.get(arm.region)?.children ?? [] : [], { owner: t, arm: { id: arm.id, label: arm.label } }));
    } else {
      t.r = r!;
      t.named = false;
      t.key = `region:${r!.kind}`;
      t.own = JSON.stringify(r!.kind === "arm" ? [r!.kind] : [r!.kind, r!.subtype, r!.label, r!.detail]);
      t.lists = [list(r!.children, { owner: t })];
    }
    t.bag = new Map();
    t.size = 0;
    for (const l of t.lists) for (const c of l.items) {
      t.size += 1 + c.size;
      t.bag.set(c.key, (t.bag.get(c.key) ?? 0) + 1);
      for (const [k, v] of c.bag) t.bag.set(k, (t.bag.get(k) ?? 0) + v);
    }
    t.hash = `${t.own}(${t.lists.map(listHash).join("")})`;
    return t;
  };
  const main = list(wf.body, {});
  let computed = 0;
  const handlers = wf.handlers.map((h) => ({
    key: `${h.kind}:${h.name ?? `?${++computed}`}`,
    h,
    list: list(h.region ? regions.get(h.region)?.children ?? [] : [], { handler: h }),
  }));
  const hash = `${listHash(main)}|${handlers.map((h) => `${h.key}${listHash(h.list)}`).sort().join("|")}`;
  return { wf, main, handlers, hash };
}

const listHash = (l: List): string => `${l.arm?.id ?? ""}[${l.items.map((t) => t.hash).join(",")}]`;

/** Every item in the lists, in reading order. */
function* walk(lists: List[]): Generator<T> {
  for (const l of lists) for (const t of l.items) { yield t; yield* walk(t.lists); }
}
const allLists = (tree: Tree): List[] => [tree.main, ...tree.handlers.map((h) => h.list)];

// ─── Alignment ───────────────────────────────────────────────────────────────────

/**
 * How sure we are that two items are the same step, 0 for "not the same". Whole numbers so
 * that sums compare exactly. A named step is its name. A branch, loop or wait has no name:
 * it is the same when it reads the same, or when it mostly holds the same steps.
 */
function weight(x: T, y: T): number {
  if (x.key !== y.key) return 0;
  if (x.hash === y.hash) return 100;
  if (x.named) return x.label === y.label ? 90 : 80;
  const same = x.label === y.label;
  if (x.size === 0 && y.size === 0) return same ? 90 : x.n?.subtype === y.n?.subtype ? 50 : 40;
  let common = 0;
  let total = 0;
  for (const [k, v] of x.bag) { common += Math.min(v, y.bag.get(k) ?? 0); total += v; }
  for (const v of y.bag.values()) total += v;
  const dice = total === 0 ? 0 : (2 * common) / total;
  return same ? Math.round(60 + 30 * dice) : dice >= 0.5 ? Math.round(30 + 40 * dice) : 0;
}

/** The pairing of two lists that keeps order and has the highest total weight. */
function lcs(a: T[], b: T[], min = 1): Array<[T, T]> {
  const w = a.map((x) => b.map((y) => { const v = weight(x, y); return v >= min ? v : 0; }));
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!, w[i]![j]! > 0 ? w[i]![j]! + dp[i + 1]![j + 1]! : 0);
  }
  const pairs: Array<[T, T]> = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (w[i]![j]! > 0 && dp[i]![j] === w[i]![j]! + dp[i + 1]![j + 1]!) pairs.push([a[i++]!, b[j++]!]);
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  return pairs;
}

interface Gap { a: T[]; b: T[] }

/** A `try` or a plain cancellation scope put around steps is reported, but the steps still run in the same order. */
const sameOrder = (box: T) => box.kind === "try" || (box.kind === "scope" && box.r?.subtype !== "with-timeout");

/** The weight from which two items are the same without leaning on where they sit. */
const SURE = 80;

function link(x: T, y: T, moved: boolean, gaps: Gap[]): void {
  x.twin = y; y.twin = x;
  if (moved) { x.moved = true; y.moved = true; }
  for (const la of x.lists) {
    const lb = x.what === "region" ? y.lists[0] : y.lists.find((l) => l.arm!.id === la.arm!.id);
    if (lb) align(la, lb, gaps);
  }
}

function align(a: List, b: List, gaps: Gap[]): void {
  a.twin = b; b.twin = a;
  let i = 0;
  let j = 0;
  const close = (ei: number, ej: number) => {
    const gap: Gap = { a: a.items.slice(i, ei), b: b.items.slice(j, ej) };
    if (gap.a.length > 0 || gap.b.length > 0) { wrapped(gap, gaps); gaps.push(gap); }
    i = ei + 1;
    j = ej + 1;
  };
  for (const [x, y] of lcs(a.items, b.items)) {
    close(a.items.indexOf(x, i), b.items.indexOf(y, j));
    link(x, y, false, gaps);
  }
  close(a.items.length, b.items.length);
}

/**
 * Steps that were wrapped in something new at the same position (a `try`, a branch, the
 * `original` arm of a new version gate), or unwrapped. Seen as: the steps removed in this
 * gap line up, in order, with the steps directly inside a container added in this gap.
 * Only steps that are surely the same are paired here: the same name, or reading the same.
 *
 * A helper function's group is how the code is organised, not a step: steps that only
 * entered or left one are paired as if nothing happened to them.
 */
function wrapped(gap: Gap, gaps: Gap[]): void {
  const run = (outer: T[], other: T[]) => {
    for (const box of outer) {
      if (box.twin || box.size === 0) continue;
      // A branch has several arms and the old steps sit in one of them: the arm they match
      // best, an exact match first. On a tie the `original` arm of a version gate wins,
      // because that is where old steps go. The other arms are then what is new.
      const free = other.filter((t) => !t.twin);
      let best: { l: List; pairs: Array<[T, T]>; score: number } | undefined;
      for (const l of box.lists) {
        const inner = l.items.filter((t) => !t.twin);
        const pairs = outer === gap.b ? lcs(free, inner, SURE) : lcs(inner, free, SURE);
        const score = pairs.reduce((sum, [x, y]) => sum + weight(x, y), 0) * 2 + Number(l.arm?.id === "original");
        if (pairs.length > 0 && (!best || score > best.score)) best = { l, pairs, score };
      }
      if (!best) continue;
      // The whole old sequence, untouched, is the whole arm of a new plain branch: a run that takes that arm does what it did before.
      const whole = box.side === "after" && box.kind === "decision" && best.pairs.length === free.length && best.pairs.length === best.l.items.length && best.pairs.every(([x, y]) => x.hash === y.hash);
      for (const [x, y] of best.pairs) {
        link(x, y, box.kind !== "group", gaps);
        if (sameOrder(box)) { x.inPlace = true; y.inPlace = true; }
        if (whole) { x.keptInArm = true; y.keptInArm = true; }
      }
    }
  };
  if (gap.a.length > 0 && gap.b.length > 0) { run(gap.b, gap.a); run(gap.a, gap.b); }
}

/** One step gone and one step new between the same neighbours: the pairs that can be called "replaced". */
function swaps(gaps: Gap[], blocked: ReadonlySet<T> = new Set()): Array<[T, T]> {
  const out: Array<[T, T]> = [];
  for (const g of gaps) {
    const x = g.a.filter((t) => !t.twin);
    const y = g.b.filter((t) => !t.twin);
    if (x.length === 1 && y.length === 1 && isStep(x[0]!) && isStep(y[0]!) && x[0]!.size === 0 && y[0]!.size === 0 && !blocked.has(x[0]!) && !blocked.has(y[0]!)) out.push([x[0]!, y[0]!]);
  }
  return out;
}

/**
 * What the alignment left unpaired on both sides, paired when there is exactly one
 * candidate: first whole subtrees that are identical, then named steps by name.
 * Two candidates on a side means we cannot tell which one moved, so neither is paired.
 * A candidate that could also be read as "replaced where it stood" has two readings, so
 * it gets neither: it is reported as removed and added, which is true either way.
 */
function pairMoves(a: Tree, b: Tree, gaps: Gap[]): Set<T> {
  const blocked = new Set<T>();
  const replaced = new Map<T, T>();
  for (const [x, y] of swaps(gaps)) { replaced.set(x, y); replaced.set(y, x); }
  for (const sig of [(t: T) => (t.kind === "end" || t.kind === "start" ? undefined : t.hash), (t: T) => (t.named ? t.key : undefined)]) {
    const index = (tree: Tree) => {
      const m = new Map<string, T[]>();
      for (const t of walk(allLists(tree))) { const s = t.twin ? undefined : sig(t); if (s !== undefined) m.set(s, [...(m.get(s) ?? []), t]); }
      return m;
    };
    const left = index(a);
    const right = index(b);
    for (const [s, xs] of left) {
      const ys = right.get(s);
      if (xs.length !== 1 || ys?.length !== 1 || xs[0]!.twin || ys[0]!.twin) continue;
      const [x, y] = [xs[0]!, ys[0]!];
      if (replaced.has(x) || replaced.has(y)) { for (const t of [x, y]) { blocked.add(t); const o = replaced.get(t); if (o) blocked.add(o); } continue; }
      link(x, y, true, gaps);
    }
  }
  return blocked;
}

export interface Comparison { before: Tree; after: Tree }

/** Align two versions of one workflow. After this every item has its `twin`, `moved` and `swap` set. */
export function compare(before: Workflow, after: Workflow): Comparison {
  const a = buildTree(before, "before");
  const b = buildTree(after, "after");
  const gaps: Gap[] = [];
  align(a.main, b.main, gaps);
  for (const ha of a.handlers) {
    const hb = b.handlers.find((h) => h.key === ha.key);
    if (hb) align(ha.list, hb.list, gaps);
  }
  const blocked = pairMoves(a, b, gaps);
  for (const [x, y] of swaps(gaps, blocked)) { x.swap = y; y.swap = x; }
  return { before: a, after: b };
}

/**
 * One list after the change with what was removed from it put back where it stood.
 * The words walk this to report in reading order; the picture draws it.
 */
export function merged(a: List | undefined, b: List | undefined): Array<{ t: T; side: "before" | "after" }> {
  const out: Array<{ t: T; side: "before" | "after" }> = (b?.items ?? []).map((t) => ({ t, side: "after" }));
  let at = 0;
  for (const x of a?.items ?? []) {
    if (x.twin) {
      const k = x.moved ? -1 : out.findIndex((e) => e.t === x.twin);
      if (k >= 0) at = k + 1;
      continue;
    }
    out.splice(at++, 0, { t: x, side: "before" });
  }
  return out;
}

/** Whether a paired item differs from its twin in something worth a sentence, apart from what it holds. */
export const ownChanged = (t: T): boolean =>
  t.twin !== undefined && t.kind !== "start" && t.kind !== "arm" && t.own !== t.twin.own && (t.side === "after" ? describe(t.twin, t) : describe(t, t.twin)).clauses.length > 0;

// ─── Words ───────────────────────────────────────────────────────────────────────

// Labels are marked inside sentences and rendered at the end: quoted in text, code in Markdown.
const Q1 = "\u0001";
const Q2 = "\u0002";
const q = (label: string) => `${Q1}${label}${Q2}`;
const plain = (s: string) => s.replace(/\u0001/g, '"').replace(/\u0002/g, '"');

const REGION_NOUN: Record<string, string> = { loop: "loop", parallel: "parallel block", race: "race", try: "block", compensation: "compensation", scope: "scope", group: "helper", arm: "branch", handler: "handler" };

function noun(t: T): string {
  if (t.r) return REGION_NOUN[t.kind] ?? t.kind;
  const n = t.n!;
  switch (n.kind) {
    case "activity": return n.subtype === "local" ? "local activity" : "activity";
    case "child": return "child workflow";
    case "signal": return n.subtype === "cancel" ? "cancel request" : "signal";
    case "decision": return n.subtype === "switch" ? "switch" : "branch";
    case "marker": return n.subtype === "patch" ? "version gate" : n.subtype === "deprecate-patch" ? "deprecated patch" : "recursive call";
    case "end": return "exit";
    case "unknown": return "unresolved step";
    default: return n.kind;
  }
}

const ref = (t: T): ItemRef => ({
  id: t.id, what: t.what, kind: t.kind,
  ...((t.n ?? t.r)!.subtype !== undefined ? { subtype: (t.n ?? t.r)!.subtype! } : {}),
  label: t.label,
  ...(t.n?.name !== undefined ? { name: t.n.name } : {}),
});

/** "activity "Ship"", "version gate "fast-ship"", and for a fork arm "branch 2 of "In parallel"". */
function named(t: T): string {
  if (t.kind === "arm" && t.up.owner) return `${t.label} of ${q(t.up.owner.label)}`;
  return `${noun(t)} ${q(t.n?.kind === "marker" && t.n.name ? t.n.name : t.label)}`;
}

function container(l: List): ContainerRef | undefined {
  if (l.handler) return { id: l.handler.id, kind: "handler", label: `${l.handler.kind} ${l.handler.name ?? "?"}`, text: `the ${l.handler.kind} handler ${q(l.handler.name === "*" ? "any" : l.handler.name ?? "?")}` };
  const o = l.owner;
  if (!o) return undefined;
  // A container with no twin exists on one side only. Say so: "the new loop", "the removed branch".
  const one = o.twin ? "" : o.side === "after" ? "new " : "removed ";
  if (l.arm) return { id: `${o.id}:${l.arm.id}`, kind: "arm", label: l.arm.label, of: ref(o), text: `the ${q(l.arm.label)} arm of ${one || o.n!.kind === "marker" ? `the ${one}${named(o)}` : q(o.label)}` };
  return { id: o.id, kind: o.kind, label: o.label, text: o.kind === "arm" ? named(o) : `the ${one}${named(o)}` };
}

function place(t: T): Place {
  const inside: ContainerRef[] = [];
  for (let l: List | undefined = t.up; l; l = l.owner?.up) { const c = container(l); if (c) inside.unshift(c); }
  const prev = t.up.items[t.up.items.indexOf(t) - 1];
  return { inside, ...(prev ? { after: ref(prev) } : {}) };
}

/** "after "Withdraw", inside the block "Compensated on failure"". */
function where(p: Place, withContainer = true): string {
  const inner = withContainer ? p.inside[p.inside.length - 1] : undefined;
  const pos = !p.after ? (p.inside.length > 0 ? "first" : "at the start") : p.after.kind === "start" ? "at the start" : `after ${q(p.after.label)}`;
  // "first" alone says nothing, so a first item always names its container.
  const first = p.inside[p.inside.length - 1];
  return !p.after && first ? `first inside ${first.text}` : inner ? `${pos}, inside ${inner.text}` : pos;
}

function listed(items: ItemRef[], max = 6): string {
  const shown = items.slice(0, max).map((i) => q(i.label)).join(", ");
  return items.length > max ? `${shown} and ${items.length - max} more` : shown;
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** Why an unknown step is unknown, as a sentence after the one that names it. */
const why = (t: T) => (t.n?.unknown ? ` It cannot be resolved: ${t.n.unknown.message.replace(/\.$/, "")}.` : "");
/** Where a fork arm sits is in its name, so it gets no "after ..." of its own. */
const at = (t: T, p: Place, lead: string) => (t.kind === "arm" ? "" : `${lead}${where(p)}`);

/** The nearest enclosing arm of a `patched()` gate. */
function gate(t: T): { id: string; arm: string; new: boolean } | undefined {
  for (let l: List | undefined = t.up; l; l = l.owner?.up) {
    const o = l.owner;
    if (l.arm && o?.n?.kind === "marker" && o.n.subtype === "patch") return { id: o.n.name ?? o.label, arm: l.arm.id, new: o.side === "after" && !o.twin };
  }
  return undefined;
}

/** Field by field, and the same as clauses a person reads. */
function describe(x: T, y: T): { fields: FieldChange[]; clauses: string[]; cosmetic: boolean; relabel: boolean } {
  const fields: FieldChange[] = [];
  const clauses: string[] = [];
  const a = (x.n ?? x.r)! as unknown as Record<string, unknown>;
  const b = (y.n ?? y.r)! as unknown as Record<string, unknown>;
  const differs = (f: string) => JSON.stringify(a[f]) !== JSON.stringify(b[f]);
  const was = (now: string, before: string) => `is now ${now} (was ${before})`;
  const text = (v: unknown) => q(String(v ?? ""));
  for (const f of ["subtype", "label", "detail", "summary", "durationMs", "timeout", "waitsFor", "unknown"]) if (differs(f)) fields.push({ field: f, before: a[f] ?? null, after: b[f] ?? null });
  const arms = (n?: StepNode) => (n?.arms ?? []).map((arm) => arm.label);
  const armsDiffer = arms(x.n).join("\n") !== arms(y.n).join("\n");
  if (armsDiffer) fields.push({ field: "arms", before: arms(x.n), after: arms(y.n) });
  const dur = (n: StepNode) => (n.durationMs !== undefined ? durationText(n.durationMs) : "a time worked out at run time");
  const names = (l?: string[]) => (l?.length ? l.map(q).join(", ") : "none");

  if (x.n && y.n) {
    const [m, n] = [x.n, y.n];
    if (n.kind === "timer" && differs("durationMs")) clauses.push(`the duration ${was(dur(n), dur(m))}`);
    if (n.kind === "wait" && (differs("timeout") || differs("durationMs"))) {
      clauses.push(!m.timeout ? `it now gives up after ${dur(n)}` : !n.timeout ? `it no longer has a timeout (was ${dur(m)})` : `the timeout ${was(dur(n), dur(m))}`);
    }
    if (differs("subtype")) {
      clauses.push(
        n.kind === "activity" ? (n.subtype === "local" ? "it is now a local activity" : "it is no longer a local activity")
        : n.kind === "child" ? (n.subtype === "start" ? "it is now started without waiting for its result" : "the workflow now waits for its result")
        : n.kind === "marker" && n.subtype === "deprecate-patch" ? "the patch is now deprecated (deprecatePatch)"
        : `its kind ${was(text(n.subtype ?? "plain"), text(m.subtype ?? "plain"))}`,
      );
    }
    if (differs("waitsFor")) clauses.push(`the messages it waits on are now ${names(n.waitsFor)} (were ${names(m.waitsFor)})`);
    if (n.kind === "decision" && armsDiffer) clauses.push(`its arms are now ${arms(n).map(q).join(", ")} (were ${arms(m).map(q).join(", ")})`);
    if (m.unknown && n.unknown && differs("unknown")) clauses.push(`the reason ${was(text(n.unknown.message), text(m.unknown.message))}`);
    if (n.kind === "decision" && (differs("label") || differs("detail"))) {
      // The sentence names the branch by its old label, so only a changed detail needs its "was".
      clauses.push(differs("label") ? `the condition is now ${text(n.label)}` : `the condition ${was(text(n.detail), text(m.detail))}`);
    }
  } else if (differs("subtype")) clauses.push(`its kind ${was(text(b.subtype ?? "plain"), text(a.subtype ?? "plain"))}`);

  // A label, detail or summary that nothing above explains.
  let cosmetic = false;
  let relabel = false;
  if (clauses.length === 0) {
    // "2 branches" on a fork only counts its arms, and an arm that came or went is reported on its own.
    const forkCount = (y.kind === "parallel" || y.kind === "race") && !differs("label");
    if (differs("label")) { clauses.push(`the label is now ${text(y.label)}`); relabel = true; cosmetic = y.named; }
    else if (differs("detail") && !forkCount) clauses.push(`its detail ${was(text(b.detail), text(a.detail))}`);
    else if (differs("summary")) { clauses.push(`its summary ${was(text(b.summary), text(a.summary))}`); cosmetic = true; }
  }
  return { fields, clauses, cosmetic, relabel };
}

type Draft = Omit<Change, "markdown"> & { rank: number };

function changesOf(c: Comparison): Draft[] {
  const out: Draft[] = [];
  /** Unpaired steps inside an unpaired container: they came or went with it. */
  const inside = (t: T): T[] => [...walk(t.lists)].filter((d) => !d.twin && isStep(d));
  /**
   * Whether the items change the command sequence, and if so whether every one of them
   * sits in the `patched` arm of a version gate.
   */
  const replayOf = (items: T[]): Pick<Change, "replay" | "patch"> => {
    const sending = items.filter((d) => d.n && sendsCommand(d.n));
    if (sending.length === 0) return {};
    const gates = sending.map(gate);
    if (!gates.every((g) => g?.arm === "patched")) return { replay: "ungated" };
    return { replay: "gated", patch: { id: gates[0]!.id, new: gates[0]!.new } };
  };
  const withSteps = (kids: T[], lead: string, word: string) => (kids.length > 0 ? `, ${lead} ${count(kids.length, word)}: ${listed(kids.map(ref))}` : "");
  const handlerRef = (h: Handler): ItemRef => ({ id: h.id, what: "node", kind: "handler", subtype: h.kind, label: h.name === "*" ? "any" : h.name ?? "?", ...(h.name ? { name: h.name } : {}) });

  /** `quiet`: inside something that was added as a whole, where only what moved in is news. */
  const visit = (a: List | undefined, b: List | undefined, quiet = false): void => {
    const entries = merged(a, b);
    for (let i = 0; i < entries.length; i++) {
      const { t, side } = entries[i]!;
      if (side === "before") {
        // What it held and still exists was moved out, and is reported where it is now.
        if (t.swap) continue;
        const kids = inside(t);
        const p = place(t);
        out.push({ rank: 0, type: "removed", item: ref(t), where: p, ...(kids.length > 0 ? { contains: kids.map(ref) } : {}), ...replayOf([t, ...kids]), text: `Removed ${named(t)}${at(t, p, " (was ")}${t.kind === "arm" ? "" : ")"}${withSteps(kids, "with its", "step")}.` });
        continue;
      }
      if (!t.twin) {
        const p = place(t);
        const kids = inside(t);
        if (quiet) { /* counted in its container's sentence */ }
        else if (t.swap) out.push({ rank: 0, type: "replaced", item: ref(t), was: ref(t.swap), where: p, ...replayOf([t]), text: `Replaced ${named(t.swap)} with ${named(t)} (${where(p)}).${why(t)}` });
        else out.push({ rank: 0, type: "added", item: ref(t), where: p, ...(kids.length > 0 ? { contains: kids.map(ref) } : {}), ...replayOf([t, ...kids]), text: `Added ${named(t)}${at(t, p, " ")}${withSteps(kids, "with", "new step")}.${why(t)}` });
        for (const l of t.lists) visit(undefined, l, true);
        continue;
      }
      const x = t.twin;
      if (t.moved) {
        // Neighbours that moved together, from one place to one place, are one sentence.
        const group = [t];
        while (entries[i + 1]?.side === "after" && entries[i + 1]!.t.moved && entries[i + 1]!.t.twin!.up === x.up && entries[i + 1]!.t.inPlace === t.inPlace && entries[i + 1]!.t.keptInArm === t.keptInArm) group.push(entries[++i]!.t);
        const from = place(x);
        const to = place(t);
        const here = x.up.twin === t.up;
        const g = gate(t);
        const gx = gate(x);
        // Old runs are untouched in two cases: the steps went into the `original` arm of a gate
        // that is new, or they moved around inside one `patched` arm.
        const gated = (g?.arm === "original" && g.new) || (g?.arm === "patched" && gx?.arm === "patched" && gx.id === g.id);
        const sends = !group.every((m) => m.inPlace) && group.some((m) => [m, ...walk(m.lists)].some((d) => d.n && sendsCommand(d.n)));
        const subject = group.length === 1 ? named(t) : `${count(group.length, "step")} (${listed(group.map(ref))})`;
        out.push({
          rank: 0, type: "moved", item: ref(t), was: ref(x), ...(group.length > 1 ? { also: group.slice(1).map(ref) } : {}), where: to, from,
          ...(!sends ? {} : gated ? { replay: "gated" as const, patch: { id: g!.id, new: g!.new } } : group.every((m) => m.keptInArm) ? { replay: "one-arm" as const } : { replay: "ungated" as const }),
          text: `Moved ${subject}: now ${where(to, !here)} (${group.length === 1 ? "was" : "were"} ${where(from, !here)}).`,
        });
        for (const m of group) inner(m.twin!, m);
        continue;
      }
      inner(x, t);
    }
  };
  /** A paired item: its own changes, then what it holds. */
  const inner = (x: T, y: T): void => {
    if (ownChanged(y)) {
      const d = describe(x, y);
      if (d.clauses.length > 0) out.push({ rank: d.cosmetic ? 3 : 2, type: "changed", item: ref(y), was: ref(x), where: place(y), fields: d.fields, ...(d.cosmetic ? { cosmetic: true as const } : {}), text: d.relabel ? `Relabelled ${named(x)} as ${q(y.label)}.` : `Changed ${named(x)}: ${d.clauses.join("; ")}.` });
    }
    const seen = new Set<List>();
    for (const lb of y.lists) { if (lb.twin) seen.add(lb.twin); visit(lb.twin, lb); }
    for (const la of x.lists) if (!seen.has(la)) visit(la, undefined);
  };

  visit(c.before.main, c.after.main);
  for (const hb of c.after.handlers) {
    const ha = c.before.handlers.find((h) => h.key === hb.key);
    if (ha) { visit(ha.list, hb.list); continue; }
    const kids = [...walk([hb.list])].filter((t) => !t.twin && isStep(t));
    const item = handlerRef(hb.h);
    out.push({ rank: 1, type: "handler-added", item, ...(kids.length > 0 ? { contains: kids.map(ref) } : {}), ...replayOf(kids), text: `Added ${hb.h.kind} handler ${q(item.label)}${withSteps(kids, "with", "step")}.${hb.h.unknown ? ` Its name cannot be resolved: ${hb.h.unknown.message.replace(/\.$/, "")}.` : ""}` });
    visit(undefined, hb.list, true);
  }
  for (const ha of c.before.handlers) {
    if (c.after.handlers.some((h) => h.key === ha.key)) continue;
    const kids = [...walk([ha.list])].filter((t) => !t.twin && isStep(t));
    const item = handlerRef(ha.h);
    out.push({ rank: 1, type: "handler-removed", item, ...(kids.length > 0 ? { contains: kids.map(ref) } : {}), ...replayOf(kids), text: `Removed ${ha.h.kind} handler ${q(item.label)}${withSteps(kids, "with its", "step")}.` });
  }
  return out.sort((m, n) => m.rank - n.rank);
}

// ─── The diff ────────────────────────────────────────────────────────────────────

/** Text that cannot break out of a Markdown code span. Nothing inside a code span is markup or a mention. */
export const markdownCode = (s: string) => `\`${s.replace(/`/g, "'").replace(/\s+/g, " ").trim() || " "}\``;
/** Markdown punctuation escaped, and a zero-width space after `@` so that no text can mention anyone. */
const escapeMd = (s: string) => s.replace(/([\\`*_{}[\]<>#|~])/g, "\\$1").replace(/@/g, "@\u200b");
/** A marked sentence as Markdown: labels become code spans, the rest is escaped. */
const markdownOf = (s: string) => s.split(Q1).map((part, i) => { if (i === 0) return escapeMd(part); const [label, rest] = part.split(Q2); return `${markdownCode(label!)}${escapeMd(rest ?? "")}`; }).join("");

export function diffIR(before: StepsIR, after: StepsIR): IRDiff {
  const workflows: WorkflowDiff[] = [];
  const summary = { changed: 0, added: 0, removed: 0, renamed: 0, unchanged: 0 };
  const hashes = new Map<Workflow, string>();
  const hash = (w: Workflow) => { let h = hashes.get(w); if (h === undefined) { h = buildTree(w).hash; hashes.set(w, h); } return h; };
  const steps = (w: Workflow) => w.nodes.filter((n) => n.kind !== "start" && n.kind !== "end" && n.kind !== "decision").length;
  // Workflows pair by name. Two with one name are listed as "name" and "name~2" in file order,
  // which shifts when a file is added, so those pair by name and file instead.
  const bare = (w: Workflow) => w.name.replace(/~\d+$/, "");
  const twice = new Set<string>();
  for (const side of [before, after]) { const seen = new Set<string>(); for (const w of side.workflows) { if (seen.has(bare(w))) twice.add(bare(w)); seen.add(bare(w)); } }
  const key = (w: Workflow) => (twice.has(bare(w)) ? `${bare(w)}\n${w.loc.file}` : w.name);
  const old = new Map(before.workflows.map((w) => [key(w), w]));
  const now = new Map(after.workflows.map((w) => [key(w), w]));
  const gone = before.workflows.filter((w) => !now.has(key(w)));
  const fresh = after.workflows.filter((w) => !old.has(key(w)));
  const none = { affected: 0, gated: 0, oneArm: 0, patches: [] };

  for (const b of after.workflows) {
    const a = old.get(key(b));
    if (!a) continue;
    const drafts = hash(a) === hash(b) ? [] : changesOf(compare(a, b));
    if (drafts.length === 0) { summary.unchanged++; continue; }
    // Sentences were built with marked labels. Here they become plain text and Markdown.
    const settle = (p?: Place): Place | undefined => (p ? { ...p, inside: p.inside.map((k) => ({ ...k, text: plain(k.text) })) } : undefined);
    const changes = drafts.map(({ rank: _rank, where: at, from, ...c }): Change => ({ ...c, ...(at ? { where: settle(at)! } : {}), ...(from ? { from: settle(from)! } : {}), text: plain(c.text), markdown: markdownOf(c.text) }));
    const affected = changes.filter((c) => c.replay);
    const patches = new Map(affected.filter((c) => c.patch).map((c) => [c.patch!.id, c.patch!]));
    summary.changed++;
    workflows.push({
      name: b.name, status: "changed", file: { before: a.loc.file, after: b.loc.file }, steps: steps(b), changes,
      replay: { affected: affected.length, gated: affected.filter((c) => c.replay === "gated").length, oneArm: affected.filter((c) => c.replay === "one-arm").length, patches: [...patches.values()] },
    });
  }
  // A workflow that only changed its name: the same steps, and no second candidate on either side.
  const renamed = new Map<Workflow, Workflow>();
  for (const b of fresh) {
    const from = gone.filter((a) => hash(a) === hash(b) && bare(a) !== bare(b));
    if (from.length === 1 && fresh.filter((o) => hash(o) === hash(b)).length === 1) renamed.set(b, from[0]!);
  }
  for (const b of fresh) {
    const a = renamed.get(b);
    if (a) { summary.renamed++; workflows.push({ name: b.name, status: "renamed", renamedFrom: a.name, file: { before: a.loc.file, after: b.loc.file }, steps: steps(b), changes: [], replay: none }); }
    else { summary.added++; workflows.push({ name: b.name, status: "added", file: { after: b.loc.file }, steps: steps(b), changes: [], replay: none }); }
  }
  const taken = new Set(renamed.values());
  for (const a of gone) {
    if (taken.has(a)) continue;
    summary.removed++;
    workflows.push({ name: a.name, status: "removed", file: { before: a.loc.file }, steps: steps(a), changes: [], replay: none });
  }
  return { same: workflows.length === 0, summary, workflows };
}

// ─── Text and Markdown ───────────────────────────────────────────────────────────

/** The first line of the Markdown output. A bot finds its own comment by it. */
export const DIFF_MARKER = "<!-- workflow-steps-diff -->";

/** GitHub refuses a comment body longer than this. */
export const GITHUB_COMMENT_LIMIT = 65536;

export interface FormatDiffOptions {
  format?: "text" | "markdown";
  /** Say what the change means for executions that are still open. Default true. */
  replayNote?: boolean;
  /** Markdown: a Mermaid diagram per workflow name, drawn under its changes. */
  diagrams?: Record<string, string>;
  /** Markdown: what was compared, as Markdown, for the summary line. For example "`main` (`1a2b3c4`) with the working tree". */
  compared?: string;
  /** Markdown: the longest output allowed, in characters. Diagrams are dropped first, then whole workflows. Default 65000. */
  maxLength?: number;
  /** Markdown: a diagram with more lines than this is folded. Default 60. */
  foldAt?: number;
}

function headline(d: IRDiff): string {
  const s = d.summary;
  return [s.changed ? `${count(s.changed, "workflow")} changed` : "", s.added ? `${s.added} added` : "", s.removed ? `${s.removed} removed` : "", s.renamed ? `${s.renamed} renamed` : ""].filter(Boolean).join(", ");
}

/**
 * What the change means for executions that are still open: one factual sentence, or
 * nothing. It counts changes that add, remove, move or replace a step that sends a
 * command, and says how many of them sit behind a `patched()` gate.
 */
export function replayNote(w: WorkflowDiff, format: "text" | "markdown" = "text"): string {
  const out = (s: string) => (format === "markdown" ? markdownOf(s) : s.replace(/[\u0001\u0002]/g, ""));
  if (w.status === "renamed") return out(`Executions started as ${q(w.renamedFrom ?? "")} need a worker that still registers that name.`);
  const { affected, gated, patches } = w.replay;
  const oneArm = w.replay.oneArm ?? 0;
  // Old steps kept whole in one arm of a new branch: true for runs that take that arm, and only those.
  const kept = oneArm === 0 ? "" : ` ${oneArm === affected ? (affected === 1 ? "It keeps" : "They keep") : `${oneArm} of them ${oneArm === 1 ? "keeps" : "keep"}`} the old steps unchanged in one arm of a new branch: an open execution replays the same commands only if it takes that arm.`;
  if (affected === 0) return "";
  const names = patches.map((p) => q(`patched(${JSON.stringify(p.id)})`)).join(", ");
  const fresh = patches.length > 0 && patches.every((p) => p.new) ? ", added in this change" : "";
  if (gated === affected) return out(`${affected === 1 ? "The step change is" : affected === 2 ? "Both step changes are" : `All ${affected} step changes are`} behind ${names}${fresh}.`);
  const alters = `${affected === 1 ? "1 step change alters" : `${affected} step changes alter`} the commands this workflow sends.`;
  return out(`${gated > 0 ? `${alters} ${gated} of them ${gated === 1 ? "is" : "are"} behind ${names}${fresh}.` : `${alters} ${affected === 1 ? "It is not" : "None is"} behind ${q("patched()")}.`}${kept}`);
}

/** Printed once under the workflows, when a change is not behind a gate. It does not know which executions exist, so it says "can". */
export const REPLAY_EXPLAINED = "Replay: a step that is added, removed, moved or replaced changes the commands a workflow sends. An execution that started on the old code and is still open can then fail replay with a non-determinism error, unless the change is behind patched().";

function statusLine(w: WorkflowDiff): string {
  if (w.status === "added") return `New workflow, ${count(w.steps, "step")}.`;
  if (w.status === "removed") return `Workflow removed. It had ${count(w.steps, "step")}.`;
  if (w.status === "renamed") return `Renamed from ${q(w.renamedFrom ?? "")}. No step changes.`;
  return "";
}

function fenced(mermaid: string, fold: boolean): string {
  const block = `\`\`\`mermaid\n${mermaid.trimEnd()}\n\`\`\``;
  return fold ? `<details><summary>Diagram</summary>\n\n${block}\n\n</details>` : block;
}

/** The diff as text for a terminal, or as Markdown for a pull request comment. */
export function formatDiff(d: IRDiff, options: FormatDiffOptions | "text" | "markdown" = {}): string {
  const o = typeof options === "string" ? { format: options } : options;
  const note = o.replayNote !== false;
  const explain = note && d.workflows.some((w) => w.replay.affected > w.replay.gated);
  if (o.format !== "markdown") {
    if (d.same) return "No step changes.\n";
    const out: string[] = [];
    const sign: Record<ChangeType, string> = { added: "+", removed: "-", moved: ">", replaced: "~", changed: "~", "handler-added": "+", "handler-removed": "-" };
    for (const w of d.workflows) {
      const file = w.file.after ?? w.file.before;
      out.push(`${w.name}${file ? `  (${file})` : ""}`);
      if (w.status !== "changed") out.push(`  ${plain(statusLine(w))}`);
      for (const c of w.changes) out.push(`  ${sign[c.type]} ${c.text}`);
      const r = note ? replayNote(w) : "";
      if (r) out.push(`  Replay: ${r}`);
      out.push("");
    }
    out.push(`${headline(d)}.`);
    if (explain) out.push("", REPLAY_EXPLAINED);
    return `${out.join("\n")}\n`;
  }

  const head = `${DIFF_MARKER}\n### Workflow step changes\n\n`;
  const compared = o.compared ? ` Compared ${o.compared}.` : "";
  if (d.same) return `${head}No step changes.${compared}\n`;
  const max = o.maxLength ?? 65000;
  const foldAt = o.foldAt ?? 60;
  const section = (w: WorkflowDiff, draw: boolean): string => {
    const file = w.file.after ?? w.file.before;
    const lines = [`#### ${escapeMd(w.name)}${file ? ` ${markdownCode(file)}` : ""}`, ""];
    if (w.status !== "changed") lines.push(markdownOf(statusLine(w)), "");
    for (const c of w.changes) lines.push(`- ${c.markdown}`);
    if (w.changes.length > 0) lines.push("");
    const r = note ? replayNote(w, "markdown") : "";
    if (r) lines.push(`> **Replay:** ${r}`, "");
    const m = o.diagrams?.[w.name];
    // A new workflow's diagram is all news and long, so it is always folded.
    if (m && draw) lines.push(fenced(m, w.status !== "changed" || m.split("\n").length > foldAt), "");
    else if (m) lines.push("_Diagram left out to keep this comment under GitHub's size limit._", "");
    return lines.join("\n");
  };
  const build = (shown: number, drawn: number): string => {
    const cut = d.workflows.length - shown;
    const tail = cut > 0 ? `_${count(cut, "more workflow")} changed and ${cut === 1 ? "is" : "are"} not shown, to keep this comment under GitHub's size limit. Run \`workflow-steps diff\` locally to see all of them._\n` : "";
    const foot = explain ? `<sub>${REPLAY_EXPLAINED.replace("patched()", "<code>patched()</code>")}</sub>\n` : "";
    return `${`${head}**${headline(d)}.**${compared}\n\n${d.workflows.slice(0, shown).map((w, i) => section(w, i < drawn)).join("\n")}${tail}${tail && foot ? "\n" : ""}${foot}`.trimEnd()}\n`;
  };
  // Too long: drop diagrams from the last workflow back, then whole workflows from the end.
  let shown = d.workflows.length;
  let drawn = shown;
  let text = build(shown, drawn);
  while (text.length > max && drawn > 0) text = build(shown, --drawn);
  while (text.length > max && shown > 0) text = build(--shown, 0);
  return text;
}
