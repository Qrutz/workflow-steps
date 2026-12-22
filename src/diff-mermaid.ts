/**
 * The diff as a picture: the workflow after the change as a Mermaid flowchart, with what
 * was removed drawn where it stood. Added, removed, changed and moved steps each have a
 * class, and a legend names the ones in use.
 *
 * Every class sets its own fill, border and text colour, so a styled step reads the same on
 * GitHub's light and dark themes. Nothing leans on colour alone: removed is dashed, added
 * has a heavy border, and the legend says which is which.
 */

import { compare, merged, ownChanged } from "./diff.js";
import type { List, T } from "./diff.js";
import type { Handler, StepNode, Workflow } from "./ir.js";
import { mermaidText } from "./mermaid.js";

export interface DiffMermaidOptions {
  /** Flow direction. Default "TD". */
  direction?: "TD" | "LR";
  /** Add each node's detail as a second line. Default false. */
  details?: boolean;
  /** Draw the legend. Default true. */
  legend?: boolean;
}

type Status = "added" | "removed" | "changed" | "moved";

// Pale fills with dark text and a strong border of the same hue: readable on white and on GitHub's dark background.
const CLASSES: Record<Status, string> = {
  added: "fill:#dafbe1,stroke:#1a7f37,color:#0f3d1c,stroke-width:3px",
  removed: "fill:#ffebe9,stroke:#cf222e,color:#6e1218,stroke-width:2px,stroke-dasharray:6 4",
  changed: "fill:#fff8c5,stroke:#9a6700,color:#4d2d00,stroke-width:3px",
  moved: "fill:#ddf4ff,stroke:#0969da,color:#0a3069,stroke-width:3px",
};
// A region keeps the theme's own fill and label colour: only its border says what happened to it.
const REGION_STYLE: Record<Status, string> = {
  added: "stroke:#1a7f37,stroke-width:3px",
  removed: "stroke:#cf222e,stroke-width:2px,stroke-dasharray:6 4",
  changed: "stroke:#9a6700,stroke-width:3px",
  moved: "stroke:#0969da,stroke-width:3px",
};
const REMOVED_EDGE = "stroke:#cf222e,stroke-width:2px";
const ORDER: Status[] = ["added", "removed", "changed", "moved"];
// The same signs as the text output, so a step's status does not hang on its colour.
const SIGN: Record<Status, string> = { added: "+", removed: "-", changed: "~", moved: ">" };

// The same shapes as toMermaid, so the diff reads like the plain diagram.
function shape(node: StepNode, text: string): string {
  const t = `"${text}"`;
  switch (node.kind) {
    case "start": case "end": case "continue-as-new": return `([${t}])`;
    case "decision": return `{${t}}`;
    case "marker": return node.arms ? `{${t}}` : `[/${t}/]`;
    case "child": return `[[${t}]]`;
    case "timer": case "wait": return `{{${t}}}`;
    case "signal": return `>${t}]`;
    default: return `[${t}]`;
  }
}

/** One changed workflow as a flowchart. `before` and `after` are the same workflow at two versions. */
export function toDiffMermaid(before: Workflow, after: Workflow, options: DiffMermaidOptions = {}): string {
  const c = compare(before, after);
  const out: string[] = [`flowchart ${options.direction ?? "TD"}`];
  const styles: string[] = [];
  const used = new Set<Status>();
  /** Mermaid ids. A removed item is keyed by its tree item, so it never collides with an id that was reused after the change. */
  const drawn = new Map<T, string>();
  let nCount = 0;
  let rCount = 0;

  const statusOf = (t: T, ghost: boolean): Status | undefined => (ghost ? "removed" : !t.twin ? "added" : t.moved ? "moved" : ownChanged(t) ? "changed" : undefined);
  const text = (n: StepNode, status?: Status): string => {
    const label = `${status ? `${SIGN[status]} ` : ""}${n.kind === "unknown" ? `? ${n.label}` : n.label}`;
    return options.details && n.detail && n.kind !== "start" ? `${mermaidText(label)}<br/>${mermaidText(n.detail)}` : mermaidText(label);
  };

  /** `ghost`: everything here was removed. Only what has no twin is drawn; what has one moved away and is drawn there. */
  const drawList = (a: List | undefined, b: List | undefined, indent: string, ghost = false): void => {
    for (const { t, side } of ghost ? (a?.items ?? []).filter((x) => !x.twin).map((x) => ({ t: x, side: "before" as const })) : merged(a, b)) {
      const gone = side === "before";
      // A fork arm is not drawn as a box of its own, so its status marks nothing and must not reach the legend.
      const status = t.kind === "arm" ? undefined : statusOf(t, gone);
      if (status) used.add(status);
      if (t.n) {
        const id = `n${++nCount}`;
        drawn.set(t, id);
        out.push(`${indent}${id}${shape(t.n, text(t.n, status))}${status ? `:::${status}` : t.n.kind === "unknown" ? ":::unknown" : ""}`);
        // Arms are said by their edge labels, as in the plain diagram: what they hold is drawn beside the node.
        if (gone) for (const l of t.lists) drawList(l, undefined, indent, true);
        else {
          for (const l of t.lists) drawList(l.twin, l, indent);
          for (const l of t.twin?.lists ?? []) if (!l.twin) drawList(l, undefined, indent, true);
        }
        continue;
      }
      const inner = t.lists[0]!;
      if (t.kind === "arm") { drawList(gone ? inner : inner.twin, gone ? undefined : inner, indent, gone); continue; }
      const id = `r${++rCount}`;
      drawn.set(t, id);
      const r = t.r!;
      out.push(`${indent}subgraph ${id}["${mermaidText(`${status ? `${SIGN[status]} ` : ""}${r.detail && options.details ? `${r.label} (${r.detail})` : r.label}`)}"]`);
      drawList(gone ? inner : inner.twin, gone ? undefined : inner, `${indent}  `, gone);
      out.push(`${indent}end`);
      if (status) styles.push(`  style ${id} ${REGION_STYLE[status]}`);
    }
  };

  drawList(c.before.main, c.after.main, "  ");

  // Handlers: the ones after the change, then the ones that were removed.
  const band: Array<{ h: Handler; list: List; status?: Status; ghost: boolean }> = [
    ...c.after.handlers.map((hb) => ({ h: hb.h, list: hb.list, ghost: false, ...(c.before.handlers.some((ha) => ha.key === hb.key) ? {} : { status: "added" as const }) })),
    ...c.before.handlers.filter((ha) => !c.after.handlers.some((hb) => hb.key === ha.key)).map((ha) => ({ h: ha.h, list: ha.list, status: "removed" as const, ghost: true })),
  ];
  const pills: string[] = [];
  if (band.length > 0) {
    out.push('  subgraph msgs["Messages"]');
    band.forEach(({ h, list, status, ghost }, i) => {
      if (status) used.add(status);
      const title = mermaidText(`${status ? `${SIGN[status]} ` : ""}${h.kind} ${h.name === "*" ? "any" : h.name ?? "? (computed)"}`);
      const holds = ghost ? list.items.some((t) => !t.twin) : list.items.length > 0 || (list.twin?.items.some((t) => !t.twin) ?? false);
      if (!holds) { pills.push(`h${i + 1}`); out.push(`    h${i + 1}(["${title}"])${status ? `:::${status}` : ""}`); return; }
      out.push(`    subgraph hr${i + 1}["${title}"]`);
      drawList(ghost ? list : list.twin, ghost ? undefined : list, "      ", ghost);
      out.push("    end");
      if (status) styles.push(`  style hr${i + 1} ${REGION_STYLE[status]}`);
    });
    out.push("  end");
  }

  // Edges. After the change: as they are. Before it: only the ones that touch something
  // removed, so a removed step stays tied to where it stood.
  const byId = (items: Iterable<T>) => new Map([...items].map((t) => [t.id, t]));
  const afterById = byId([...drawn.keys()].filter((t) => t.side === "after"));
  const beforeAll = new Map<string, T>();
  const collect = (lists: List[]) => { for (const l of lists) for (const t of l.items) { beforeAll.set(t.id, t); collect(t.lists); } };
  collect([c.before.main, ...c.before.handlers.map((h) => h.list)]);
  let links = 0;
  const removedLinks: number[] = [];
  const edge = (from: string, to: string, arrow: string, label?: string) => { out.push(`  ${from} ${arrow}${label ? `|"${mermaidText(label)}"|` : ""} ${to}`); return links++; };
  for (const e of c.after.wf.edges) {
    const from = afterById.get(e.from);
    const to = afterById.get(e.to);
    if (!from || !to) continue;
    edge(drawn.get(from)!, drawn.get(to)!, e.kind === "loop-back" ? "-.->" : "-->", e.kind === "loop-back" ? "next run" : e.label);
  }
  /** A step before the change, as drawn: itself when it was removed, else the step it became. */
  const then = (id: string): { id?: string; ghost: boolean } => {
    const t = beforeAll.get(id);
    return t?.twin ? { id: drawn.get(t.twin), ghost: false } : { id: t ? drawn.get(t) : undefined, ghost: true };
  };
  for (const e of c.before.wf.edges) {
    const from = then(e.from);
    const to = then(e.to);
    if (!from.id || !to.id || (!from.ghost && !to.ghost)) continue;
    removedLinks.push(edge(from.id, to.id, "-.->", e.kind === "loop-back" ? "next run" : e.label));
  }
  // A try and its compensation, as in the plain diagram.
  for (const [t, id] of drawn) {
    if (t.kind !== "compensation" || !t.r?.of) continue;
    const guarded = [...drawn].find(([o]) => o.side === t.side && o.id === t.r!.of);
    if (!guarded) continue;
    const k = edge(guarded[1], id, "-.->", t.r.subtype === "on-cancel" ? "if cancelled" : "on failure");
    if (!t.twin && t.side === "before") removedLinks.push(k);
  }

  const keys = options.legend !== false ? ORDER.filter((s) => used.has(s)) : [];
  if (keys.length > 0) {
    out.push('  subgraph legend["Legend"]');
    for (const s of keys) out.push(`    key_${s}["${mermaidText(`${SIGN[s]} ${s}`)}"]:::${s}`);
    out.push("  end");
  }
  // Invisible links stack the legend and the handlers into narrow columns. Left alone they
  // sit in one row, and the picture gets so wide that the flow is scaled down to nothing.
  const stack = (ids: string[]) => { for (let i = 1; i < ids.length; i++) out.push(`  ${ids[i - 1]} ~~~ ${ids[i]}`); };
  stack(pills);
  stack(keys.map((s) => `key_${s}`));
  for (const s of ORDER) if (used.has(s)) out.push(`  classDef ${s} ${CLASSES[s]}`);
  if (out.some((l) => l.endsWith(":::unknown"))) out.push("  classDef unknown stroke-dasharray: 4 3");
  out.push(...styles);
  if (removedLinks.length > 0) out.push(`  linkStyle ${removedLinks.join(",")} ${REMOVED_EDGE}`);
  return `${out.join("\n")}\n`;
}
