/**
 * Two step graphs compared by node id: what a pull request added, removed or changed.
 * Source positions are ignored, so moving code without changing steps is no diff.
 */

import type { StepNode, StepsIR, Workflow } from "./ir.js";

export interface NodeChange { id: string; label: string; fields: Array<{ field: string; before: unknown; after: unknown }> }

export interface WorkflowDiff {
  name: string;
  status: "added" | "removed" | "changed" | "same";
  added: Array<{ id: string; kind: string; label: string }>;
  removed: Array<{ id: string; kind: string; label: string }>;
  changed: NodeChange[];
  edges: { added: string[]; removed: string[] };
  handlers: { added: string[]; removed: string[] };
}

export interface IRDiff { same: boolean; workflows: WorkflowDiff[] }

const brief = (n: StepNode) => ({ id: n.id, kind: n.kind, label: n.label });
const FIELDS = ["kind", "subtype", "label", "detail", "name", "summary", "durationMs", "region", "unknown"] as const;

function diffWorkflow(a: Workflow | undefined, b: Workflow | undefined): WorkflowDiff {
  const name = (b ?? a)!.name;
  const an = new Map((a?.nodes ?? []).map((n) => [n.id, n]));
  const bn = new Map((b?.nodes ?? []).map((n) => [n.id, n]));
  const added = [...bn.values()].filter((n) => !an.has(n.id)).map(brief);
  const removed = [...an.values()].filter((n) => !bn.has(n.id)).map(brief);
  const changed: NodeChange[] = [];
  for (const [id, after] of bn) {
    const before = an.get(id);
    if (!before) continue;
    const fields: NodeChange["fields"] = [];
    for (const f of FIELDS) if (before[f] !== after[f]) fields.push({ field: f, before: before[f], after: after[f] });
    const arms = (n: StepNode) => (n.arms ?? []).map((x) => x.label).join(" / ");
    if (arms(before) !== arms(after)) fields.push({ field: "arms", before: arms(before), after: arms(after) });
    if (fields.length > 0) changed.push({ id, label: after.label, fields });
  }
  const ae = new Set((a?.edges ?? []).map((e) => e.id));
  const be = new Set((b?.edges ?? []).map((e) => e.id));
  const ah = new Set((a?.handlers ?? []).map((h) => h.id));
  const bh = new Set((b?.handlers ?? []).map((h) => h.id));
  const edges = { added: [...be].filter((e) => !ae.has(e)), removed: [...ae].filter((e) => !be.has(e)) };
  const handlers = { added: [...bh].filter((e) => !ah.has(e)), removed: [...ah].filter((e) => !bh.has(e)) };
  const touched = added.length + removed.length + changed.length + edges.added.length + edges.removed.length + handlers.added.length + handlers.removed.length > 0;
  return { name, status: !a ? "added" : !b ? "removed" : touched ? "changed" : "same", added, removed, changed, edges, handlers };
}

export function diffIR(before: StepsIR, after: StepsIR): IRDiff {
  const names = [...new Set([...before.workflows.map((w) => w.name), ...after.workflows.map((w) => w.name)])];
  const workflows = names.map((n) => diffWorkflow(before.workflows.find((w) => w.name === n), after.workflows.find((w) => w.name === n)));
  return { same: workflows.every((w) => w.status === "same"), workflows };
}

/** The diff as text a reviewer reads. `markdown` for a pull request comment. */
export function formatDiff(d: IRDiff, format: "text" | "markdown" = "text"): string {
  if (d.same) return "No step changes.\n";
  const md = format === "markdown";
  const out: string[] = [];
  for (const w of d.workflows) {
    if (w.status === "same") continue;
    out.push(md ? `### ${w.name} (${w.status})` : `${w.name} (${w.status})`);
    for (const n of w.added) out.push(`${md ? "- " : "  "}+ ${n.label}  [${n.kind}] ${md ? `\`${n.id}\`` : n.id}`);
    for (const n of w.removed) out.push(`${md ? "- " : "  "}- ${n.label}  [${n.kind}] ${md ? `\`${n.id}\`` : n.id}`);
    for (const c of w.changed) {
      out.push(`${md ? "- " : "  "}~ ${c.label}  ${md ? `\`${c.id}\`` : c.id}`);
      for (const f of c.fields) out.push(`${md ? "  - " : "      "}${f.field}: ${JSON.stringify(f.before ?? null)} → ${JSON.stringify(f.after ?? null)}`);
    }
    for (const h of w.handlers.added) out.push(`${md ? "- " : "  "}+ handler ${h}`);
    for (const h of w.handlers.removed) out.push(`${md ? "- " : "  "}- handler ${h}`);
    if (w.status === "changed" && (w.edges.added.length > 0 || w.edges.removed.length > 0)) {
      out.push(`${md ? "- " : "  "}edges: ${w.edges.added.length} added, ${w.edges.removed.length} removed`);
    }
    out.push("");
  }
  return `${out.join("\n").trimEnd()}\n`;
}
