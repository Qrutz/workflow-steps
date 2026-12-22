/**
 * The step graph as a Mermaid flowchart. Regions are subgraphs, arms are edge labels,
 * handlers sit in their own subgraph beside the flow. Text only: no layout is computed here.
 */

import type { Region, StepNode, StepsIR, Workflow } from "./ir.js";

export interface MermaidOptions {
  /** Flow direction. Default "TD". */
  direction?: "TD" | "LR";
  /** Only this workflow, when given an IR with several. */
  workflow?: string;
  /** Add each node's detail as a second line. Default false. */
  details?: boolean;
  /** Draw the handler band. Default true. */
  handlers?: boolean;
  /** Draw `try` regions and the dotted edge to their compensation. Default true. */
  tryRegions?: boolean;
}

/** Text safe inside a quoted Mermaid label. */
export function mermaidText(s: string): string {
  return s
    .replace(/#/g, "#35;")
    .replace(/&/g, "#38;")
    .replace(/"/g, "#quot;")
    .replace(/</g, "#lt;")
    .replace(/>/g, "#gt;")
    .replace(/`/g, "'")
    .replace(/\s*\n\s*/g, " ");
}

export function toMermaid(input: StepsIR | Workflow, options: MermaidOptions = {}): string {
  const all = "workflows" in input ? input.workflows : [input];
  const workflows = options.workflow ? all.filter((w) => w.name === options.workflow) : all;
  const out: string[] = [`flowchart ${options.direction ?? "TD"}`];
  const many = workflows.length > 1;
  let usesUnknown = false;
  workflows.forEach((wf, wi) => {
    const prefix = many ? `w${wi + 1}_` : "";
    const pad = many ? "    " : "  ";
    if (many) out.push(`  subgraph ${prefix}wf["${mermaidText(wf.title ? `${wf.name}: ${wf.title}` : wf.name)}"]`);
    usesUnknown = drawWorkflow(wf, prefix, pad, out, options) || usesUnknown;
    if (many) out.push("  end");
  });
  if (usesUnknown) out.push("  classDef unknown stroke-dasharray: 4 3");
  return `${out.join("\n")}\n`;
}

function drawWorkflow(wf: Workflow, prefix: string, pad: string, out: string[], options: MermaidOptions): boolean {
  const ids = new Map<string, string>();
  let n = 0;
  let r = 0;
  const nodeRef = (id: string) => { let v = ids.get(id); if (!v) { v = `${prefix}n${++n}`; ids.set(id, v); } return v; };
  const regionRef = (id: string) => { let v = ids.get(id); if (!v) { v = `${prefix}r${++r}`; ids.set(id, v); } return v; };
  const nodes = new Map(wf.nodes.map((x) => [x.id, x]));
  const regions = new Map(wf.regions.map((x) => [x.id, x]));
  const showTry = options.tryRegions !== false;
  let unknown = false;

  const text = (node: StepNode): string => {
    const label = node.kind === "unknown" ? `? ${node.label}` : node.label;
    return options.details && node.detail && node.kind !== "start" ? `${mermaidText(label)}<br/>${mermaidText(node.detail)}` : mermaidText(label);
  };
  const shape = (node: StepNode): string => {
    const t = `"${text(node)}"`;
    switch (node.kind) {
      // Leaving a loop or skipping a round is not the end of the run: a flag, not the Start/End pill.
      case "end": return node.subtype === "break" || node.subtype === "continue" ? `>${t}]` : `([${t}])`;
      case "start": case "continue-as-new": return `([${t}])`;
      case "decision": return `{${t}}`;
      case "marker": return node.arms ? `{${t}}` : `[/${t}/]`;
      case "child": return `[[${t}]]`;
      case "timer": case "wait": return `{{${t}}}`;
      case "signal": return `>${t}]`;
      default: return `[${t}]`;
    }
  };

  const drawChildren = (children: string[], indent: string): void => {
    for (const id of children) {
      const node = nodes.get(id);
      if (node) {
        if (node.kind === "unknown") unknown = true;
        out.push(`${indent}${nodeRef(id)}${shape(node)}${node.kind === "unknown" ? ":::unknown" : ""}`);
        for (const arm of node.arms ?? []) if (arm.region) drawChildren(regions.get(arm.region)!.children, indent);
        continue;
      }
      const region = regions.get(id);
      if (!region) continue;
      drawRegion(region, indent);
    }
  };
  const drawRegion = (region: Region, indent: string): void => {
    // An arm is said by its edge label; a hidden try is just its steps.
    if (region.kind === "arm" || (region.kind === "try" && !showTry)) { drawChildren(region.children, indent); return; }
    const title = region.detail && options.details ? `${region.label} (${region.detail})` : region.label;
    out.push(`${indent}subgraph ${regionRef(region.id)}["${mermaidText(title)}"]`);
    drawChildren(region.children, `${indent}  `);
    out.push(`${indent}end`);
  };

  drawChildren(wf.body, pad);

  if (options.handlers !== false && wf.handlers.length > 0) {
    out.push(`${pad}subgraph ${prefix}msgs["Messages"]`);
    wf.handlers.forEach((h, i) => {
      // A definition the analyser could not read: neither its name nor its kind is known. Not "computed".
      const unread = h.unknown?.code === "unresolved-handler";
      const name = h.name === "*" ? "any" : h.name ?? (unread ? "? (definition not read)" : "? (computed)");
      const region = h.region ? regions.get(h.region) : undefined;
      if (region) {
        out.push(`${pad}  subgraph ${regionRef(region.id)}["${mermaidText(unread ? `handler ${name}` : `${h.kind} ${name}`)}"]`);
        drawChildren(region.children, `${pad}    `);
        out.push(`${pad}  end`);
      } else {
        if (h.unknown) unknown = true;
        out.push(`${pad}  ${prefix}h${i + 1}(["${mermaidText(unread ? `handler ${name}` : `${h.kind} ${name}`)}"])${h.unknown ? ":::unknown" : ""}`);
      }
    });
    out.push(`${pad}end`);
  }

  for (const e of wf.edges) {
    if (!ids.has(e.from) || !ids.has(e.to)) continue;
    // A loop-back to the start is continue-as-new; any other one is the next round of a loop.
    const label = e.kind !== "loop-back" ? e.label : e.id.endsWith("~next") ? (e.label ? `${e.label}, next round` : "next round") : "next run";
    const arrow = e.kind === "loop-back" ? "-.->" : "-->";
    out.push(`${pad}${ids.get(e.from)} ${arrow}${label ? `|"${mermaidText(label)}"|` : ""} ${ids.get(e.to)}`);
  }
  if (showTry) {
    for (const region of wf.regions) {
      if (region.kind !== "compensation" || !region.of || !ids.has(region.of) || !ids.has(region.id)) continue;
      out.push(`${pad}${ids.get(region.of)} -.->|"${region.subtype === "on-cancel" ? "if cancelled" : "on failure"}"| ${ids.get(region.id)}`);
    }
  }
  return unknown;
}

export function toJSON(ir: StepsIR): string {
  return `${JSON.stringify(ir, null, 2)}\n`;
}
