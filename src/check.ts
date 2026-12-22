/**
 * "Is this workflow diagrammable": counts what the analyser could not resolve and what
 * nobody labelled. For CI.
 */

import type { Loc, StepsIR } from "./ir.js";

export interface CheckOptions {
  /** `unknown` nodes and handlers allowed per workflow. Default 0. */
  maxUnknown?: number;
  /** Activities and child workflows whose label was derived from an identifier, allowed per workflow. Default: no limit. */
  maxUnlabeled?: number;
}

export interface CheckFinding { id: string; label: string; reason: string; loc: Loc }

export interface CheckResult {
  ok: boolean;
  workflows: Array<{ name: string; ok: boolean; steps: number; unknown: CheckFinding[]; unlabeled: CheckFinding[] }>;
}

export function check(ir: StepsIR, options: CheckOptions = {}): CheckResult {
  const maxUnknown = options.maxUnknown ?? 0;
  const maxUnlabeled = options.maxUnlabeled ?? Number.POSITIVE_INFINITY;
  const workflows = ir.workflows.map((wf) => {
    const unknown: CheckFinding[] = [
      ...wf.nodes.filter((n) => n.kind === "unknown").map((n) => ({ id: n.id, label: n.label, reason: n.unknown?.message ?? "not resolved", loc: n.loc })),
      ...wf.handlers.filter((h) => h.unknown).map((h) => ({ id: h.id, label: `${h.kind} handler`, reason: h.unknown!.message, loc: h.loc })),
    ];
    const unlabeled: CheckFinding[] = wf.nodes
      .filter((n) => (n.kind === "activity" || n.kind === "child") && n.labelSource === "derived")
      .map((n) => ({ id: n.id, label: n.label, reason: "the label was derived from the identifier; add a summary or a comment", loc: n.loc }));
    const steps = wf.nodes.filter((n) => !["start", "end", "decision"].includes(n.kind)).length;
    return { name: wf.name, ok: unknown.length <= maxUnknown && unlabeled.length <= maxUnlabeled, steps, unknown, unlabeled };
  });
  return { ok: workflows.every((w) => w.ok), workflows };
}
