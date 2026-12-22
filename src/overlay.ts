/**
 * A run, laid over the step graph: a Temporal event history mapped onto IR nodes.
 *
 * The rule is the one the analyser follows: never guess. An event is matched to a node
 * only when exactly one node can have produced it:
 *
 *   summary   the event carries a `summary` and one node has that static summary (or id)
 *   unique    one node in the workflow has that activity type / child type / signal name
 *   duration  one timer node has that static duration, and no timer has a computed one
 *   order     several nodes share the name, and ALL of them sit on the straight line of
 *             the workflow (not in a loop, a decision arm, a handler or a compensation),
 *             so the k-th event can only be the k-th node
 *
 * Anything else lands in `unmatched` with the reason and the candidate node ids.
 * See docs/overlay.md for what each event maps to and how to make matching exact.
 */

import type { Region, StepNode, StepsIR, Workflow } from "./ir.js";

export interface HistoryEvent {
  eventId?: string | number;
  eventTime?: string;
  eventType?: string;
  [attributes: string]: unknown;
}

/** What `temporal workflow show --output json` and the Web UI download produce. */
export type History = { events?: HistoryEvent[] } | HistoryEvent[];

export type NodeStatus = "running" | "completed" | "failed" | "timed-out" | "canceled";

export interface NodeRun {
  /** The status of the most recent time the node ran. */
  status: NodeStatus;
  /** How many times it ran. */
  hits: number;
  firstAt?: string;
  lastAt?: string;
  lastError?: string;
  /** How the events were tied to this node. */
  match: "summary" | "unique" | "duration" | "order" | "implicit";
}

export interface UnmatchedEvent {
  eventId: string;
  eventType: string;
  /** The activity type, child workflow type, signal name or timer duration the event carries. */
  name?: string;
  reason: string;
  /** The nodes it could have been. */
  candidates?: string[];
}

export interface OverlayResult {
  workflow: string;
  run: { status: "running" | "completed" | "failed" | "timed-out" | "canceled" | "terminated" | "continued-as-new"; startedAt?: string; closedAt?: string; failure?: string };
  nodes: Record<string, NodeRun>;
  /** Signals and updates received, by handler id. */
  handlers: Record<string, { hits: number; firstAt?: string; lastAt?: string }>;
  unmatched: UnmatchedEvent[];
  /** Events that say nothing about a step (workflow tasks and the like). */
  ignored: number;
}

export interface OverlayOptions {
  /** Which workflow of the IR the history belongs to. Default: the history's workflow type, else the only workflow. */
  workflow?: string;
}

// ── Reading events ──

function typeOf(e: HistoryEvent): string {
  const t = String(e.eventType ?? "");
  if (!t.startsWith("EVENT_TYPE_")) return t;
  return t.slice("EVENT_TYPE_".length).toLowerCase().split("_").map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w)).join("");
}

type Attrs = Record<string, any>;

function attrsOf(e: HistoryEvent): Attrs {
  for (const [k, v] of Object.entries(e)) if (k.endsWith("EventAttributes") && v && typeof v === "object") return v as Attrs;
  return {};
}

function decodeBase64(s: string): string | null {
  try {
    const bin = atob(s);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch { return null; }
}

/** A payload's value when it is JSON. The CLI prints `data` base64-encoded; some exports decode it. */
function payloadValue(p: unknown): unknown {
  if (p === null || p === undefined) return undefined;
  if (typeof p === "string") return p;
  const o = p as Attrs;
  if (Array.isArray(o.payloads)) return payloadValue(o.payloads[0]);
  if (o.data === undefined) return undefined;
  if (typeof o.data !== "string") return o.data;
  const text = decodeBase64(o.data) ?? o.data;
  try { return JSON.parse(text); } catch { return text; }
}

function summaryOf(e: HistoryEvent): string | undefined {
  const v = payloadValue((e.userMetadata as Attrs | undefined)?.summary);
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** "172800s", "1.5s" or `{ seconds, nanos }` as milliseconds. */
function protoDurationMs(d: unknown): number | null {
  if (typeof d === "string") { const m = /^(-?\d+(?:\.\d+)?)s$/.exec(d); return m ? Math.round(Number(m[1]) * 1000) : null; }
  if (d && typeof d === "object") { const o = d as Attrs; return Math.round(Number(o.seconds ?? 0) * 1000 + Number(o.nanos ?? 0) / 1e6); }
  return null;
}

// ── The overlay ──

export function overlay(input: StepsIR | Workflow, history: History, options: OverlayOptions = {}): OverlayResult {
  const events = Array.isArray(history) ? history : history.events ?? [];
  const all = "workflows" in input ? input.workflows : [input];
  const started = events.find((e) => typeOf(e) === "WorkflowExecutionStarted");
  const historyType: string | undefined = started ? attrsOf(started).workflowType?.name : undefined;
  const wanted = options.workflow ?? historyType;
  const wf = all.find((w) => w.name === wanted) ?? (all.length === 1 && !options.workflow ? all[0] : undefined);
  if (!wf) {
    throw new Error(`overlay: no workflow "${wanted ?? "?"}" in the step graph (it has: ${all.map((w) => w.name).join(", ") || "none"})`);
  }

  const regions = new Map<string, Region>(wf.regions.map((r) => [r.id, r]));
  /** On the straight line: runs at most once, unconditionally, in source order. */
  const straight = (n: StepNode): boolean => {
    for (let id = n.region; id; id = regions.get(id)?.parent) {
      const r = regions.get(id);
      if (!r) return false;
      if (r.kind === "try" || r.kind === "group" || r.kind === "scope") continue;
      if (r.kind === "parallel" || r.kind === "race") { if (r.subtype === "each" || r.subtype === "pool") return false; continue; }
      // An arm of a parallel/race fork always runs; an arm of a decision may not.
      if (r.kind === "arm" && r.of && regions.has(r.of)) continue;
      return false;
    }
    return true;
  };

  const result: OverlayResult = { workflow: wf.name, run: { status: "running" }, nodes: {}, handlers: {}, unmatched: [], ignored: 0 };
  const ordinal = new Map<string, number>();
  /** The event that opened a step (scheduled, started, initiated) → the node it was matched to. */
  const open = new Map<string, string>();
  const idOf = (e: HistoryEvent) => String(e.eventId ?? "");

  const touch = (nodeId: string, at: string | undefined, match: NodeRun["match"], isNew: boolean): NodeRun => {
    let r = result.nodes[nodeId];
    if (!r) { r = { status: "running", hits: 0, match }; result.nodes[nodeId] = r; }
    if (isNew) { r.hits++; r.status = "running"; delete r.lastError; }
    if (at) { if (!r.firstAt) r.firstAt = at; r.lastAt = at; }
    return r;
  };
  const miss = (e: HistoryEvent, name: string | undefined, reason: string, candidates?: StepNode[]) => {
    result.unmatched.push({ eventId: idOf(e), eventType: typeOf(e), ...(name ? { name } : {}), reason, ...(candidates && candidates.length > 0 ? { candidates: candidates.map((c) => c.id) } : {}) });
  };

  /** The one node an event can belong to, or the reason there is not one. */
  function pick(cands: StepNode[], summary: string | undefined, key: string, what: string): { node: StepNode; match: NodeRun["match"] } | { reason: string; candidates: StepNode[] } {
    if (summary) {
      const by = wf!.nodes.filter((n) => n.summary === summary || n.id === summary);
      if (by.length === 1) return { node: by[0]!, match: "summary" };
      if (by.length > 1) return { reason: `${by.length} nodes carry the summary "${summary}"`, candidates: by };
      // A summary no node declares was built at run time: only nodes without a static one can have sent it.
      cands = cands.filter((n) => !n.summary);
    } else {
      // No summary on the event: a node with a static summary did not send it.
      cands = cands.filter((n) => !n.summary);
    }
    if (cands.length === 0) {
      // Nothing declares it. If the graph has unknown nodes, the event may lie behind one of them.
      const behind = wf!.nodes.filter((n) => n.kind === "unknown");
      return { reason: `no node in the step graph is ${what}${behind.length > 0 ? "; it may lie behind an unknown node" : ""}`, candidates: behind };
    }
    if (cands.length === 1) return { node: cands[0]!, match: "unique" };
    if (cands.every(straight)) {
      const k = ordinal.get(key) ?? 0;
      ordinal.set(key, k + 1);
      if (k < cands.length) return { node: cands[k]!, match: "order" };
      return { reason: `${what} ran more often than its ${cands.length} call sites on the main line explain`, candidates: cands };
    }
    return { reason: `${cands.length} call sites are ${what} and no summary tells them apart`, candidates: cands };
  }

  const opened = (e: HistoryEvent, cands: StepNode[], key: string, what: string, name: string | undefined) => {
    const p = pick(cands, summaryOf(e), key, what);
    if ("reason" in p) { miss(e, name, p.reason, p.candidates); return; }
    touch(p.node.id, e.eventTime, p.match, true);
    open.set(idOf(e), p.node.id);
  };
  const closed = (e: HistoryEvent, openerId: unknown, status: NodeStatus, error?: string) => {
    const nodeId = open.get(String(openerId ?? ""));
    // The opener was reported once already; its outcome adds nothing.
    if (!nodeId) { result.ignored++; return; }
    const r = touch(nodeId, e.eventTime, result.nodes[nodeId]!.match, false);
    r.status = status;
    if (error) r.lastError = error;
  };
  const failureText = (a: Attrs): string | undefined => {
    const f = a.failure;
    if (!f) return undefined;
    const cause = f.cause?.message ? `: ${f.cause.message}` : "";
    return `${f.message ?? "failed"}${cause}`;
  };

  for (const e of events) {
    const type = typeOf(e);
    const a = attrsOf(e);
    switch (type) {
      case "WorkflowExecutionStarted": {
        result.run.startedAt = e.eventTime;
        const start = wf.nodes.find((n) => n.kind === "start");
        if (start) touch(start.id, e.eventTime, "implicit", true).status = "completed";
        break;
      }
      case "WorkflowExecutionCompleted": result.run.status = "completed"; result.run.closedAt = e.eventTime; break;
      case "WorkflowExecutionFailed": result.run.status = "failed"; result.run.closedAt = e.eventTime; result.run.failure = failureText(a); break;
      case "WorkflowExecutionTimedOut": result.run.status = "timed-out"; result.run.closedAt = e.eventTime; break;
      case "WorkflowExecutionCanceled": result.run.status = "canceled"; result.run.closedAt = e.eventTime; break;
      case "WorkflowExecutionTerminated": result.run.status = "terminated"; result.run.closedAt = e.eventTime; break;
      case "WorkflowExecutionContinuedAsNew": {
        result.run.status = "continued-as-new"; result.run.closedAt = e.eventTime;
        const cands = wf.nodes.filter((n) => n.kind === "continue-as-new");
        if (cands.length === 1) touch(cands[0]!.id, e.eventTime, "unique", true).status = "completed";
        else miss(e, undefined, cands.length === 0 ? "no continueAsNew in the step graph" : `${cands.length} continueAsNew call sites; the history does not say which one ran`, cands);
        break;
      }

      case "ActivityTaskScheduled": {
        const name: string | undefined = a.activityType?.name;
        opened(e, wf.nodes.filter((n) => n.kind === "activity" && n.subtype !== "local" && n.name === name), `activity:${name}`, `activity ${name}`, name);
        break;
      }
      case "ActivityTaskStarted": closed(e, a.scheduledEventId, "running"); break;
      case "ActivityTaskCompleted": closed(e, a.scheduledEventId, "completed"); break;
      case "ActivityTaskFailed": closed(e, a.scheduledEventId, "failed", failureText(a)); break;
      case "ActivityTaskTimedOut": closed(e, a.scheduledEventId, "timed-out", failureText(a)); break;
      case "ActivityTaskCanceled": closed(e, a.scheduledEventId, "canceled"); break;

      case "TimerStarted": {
        const ms = protoDurationMs(a.startToFireTimeout);
        const timers = wf.nodes.filter((n) => n.kind === "timer" || (n.kind === "wait" && n.timeout));
        const name = ms !== null ? `${ms}ms` : undefined;
        const summary = summaryOf(e);
        // A timer says how long it is: one node with that static duration, and none computed, is exact.
        const noSummary = timers.filter((n) => !n.summary);
        const same = noSummary.filter((n) => n.durationMs === ms);
        if (!summary && ms !== null && same.length === 1 && noSummary.every((n) => n.durationMs !== undefined)) {
          touch(same[0]!.id, e.eventTime, "duration", true);
          open.set(idOf(e), same[0]!.id);
          break;
        }
        const narrowed = !summary && ms !== null && same.length > 1 && noSummary.every((n) => n.durationMs !== undefined) ? same : timers;
        opened(e, narrowed, `timer:${narrowed === same ? ms : "*"}`, ms !== null ? `a timer of ${name}` : "a timer", name);
        break;
      }
      case "TimerFired": {
        const nodeId = open.get(String(a.startedEventId ?? ""));
        // A wait whose timer fired ran out of time; a sleep whose timer fired is done.
        closed(e, a.startedEventId, nodeId && wf.nodes.find((n) => n.id === nodeId)?.kind === "wait" ? "timed-out" : "completed");
        break;
      }
      case "TimerCanceled": {
        const nodeId = open.get(String(a.startedEventId ?? ""));
        // A wait cancels its timer when what it waited for arrived.
        closed(e, a.startedEventId, nodeId && wf.nodes.find((n) => n.id === nodeId)?.kind === "wait" ? "completed" : "canceled");
        break;
      }

      case "StartChildWorkflowExecutionInitiated": {
        const name: string | undefined = a.workflowType?.name;
        opened(e, wf.nodes.filter((n) => n.kind === "child" && n.name === name), `child:${name}`, `child workflow ${name}`, name);
        break;
      }
      case "StartChildWorkflowExecutionFailed": closed(e, a.initiatedEventId, "failed", a.cause ? String(a.cause) : undefined); break;
      case "ChildWorkflowExecutionStarted": closed(e, a.initiatedEventId, "running"); break;
      case "ChildWorkflowExecutionCompleted": closed(e, a.initiatedEventId, "completed"); break;
      case "ChildWorkflowExecutionFailed": closed(e, a.initiatedEventId, "failed", failureText(a)); break;
      case "ChildWorkflowExecutionTimedOut": closed(e, a.initiatedEventId, "timed-out"); break;
      case "ChildWorkflowExecutionCanceled": closed(e, a.initiatedEventId, "canceled"); break;
      case "ChildWorkflowExecutionTerminated": closed(e, a.initiatedEventId, "failed", "terminated"); break;

      case "SignalExternalWorkflowExecutionInitiated": {
        const name: string | undefined = a.signalName;
        opened(e, wf.nodes.filter((n) => n.kind === "signal" && n.subtype !== "cancel" && n.name === name), `signal:${name}`, `a signal ${name} sent`, name);
        break;
      }
      case "ExternalWorkflowExecutionSignaled": closed(e, a.initiatedEventId, "completed"); break;
      case "SignalExternalWorkflowExecutionFailed": closed(e, a.initiatedEventId, "failed", a.cause ? String(a.cause) : undefined); break;
      case "RequestCancelExternalWorkflowExecutionInitiated":
        opened(e, wf.nodes.filter((n) => n.kind === "signal" && n.subtype === "cancel"), "signal:cancel", "a cancel request", undefined);
        break;
      case "ExternalWorkflowExecutionCancelRequested": closed(e, a.initiatedEventId, "completed"); break;
      case "RequestCancelExternalWorkflowExecutionFailed": closed(e, a.initiatedEventId, "failed", a.cause ? String(a.cause) : undefined); break;

      case "WorkflowExecutionSignaled":
      case "WorkflowExecutionUpdateAccepted": {
        const kind = type === "WorkflowExecutionSignaled" ? "signal" : "update";
        const name: string | undefined = kind === "signal" ? a.signalName : a.acceptedRequest?.input?.name;
        const h = wf.handlers.find((x) => x.kind === kind && x.name === name) ?? wf.handlers.find((x) => x.kind === kind && x.name === "*");
        if (!h) { miss(e, name, `no ${kind} handler named ${name ?? "?"} is registered where the analyser can see it`); break; }
        const r = result.handlers[h.id] ?? (result.handlers[h.id] = { hits: 0 });
        r.hits++;
        if (e.eventTime) { if (!r.firstAt) r.firstAt = e.eventTime; r.lastAt = e.eventTime; }
        break;
      }

      case "MarkerRecorded": {
        const marker = String(a.markerName ?? "");
        if (marker === "core_patch") {
          const id = payloadValue(a.details?.patch_id ?? a.details?.patchId);
          const name = typeof id === "string" ? id : undefined;
          const p = pick(wf.nodes.filter((n) => n.kind === "marker" && n.name === name), undefined, `marker:${name}`, `a version gate ${name ?? "?"}`);
          if ("reason" in p) miss(e, name, p.reason, p.candidates);
          else touch(p.node.id, e.eventTime, p.match, true).status = "completed";
        } else if (marker === "core_local_activity") {
          const data = payloadValue(a.details?.data) as Attrs | undefined;
          const name: string | undefined = data && typeof data === "object" ? data.activity_type ?? data.activityType : undefined;
          if (!name) { miss(e, undefined, "a local activity marker whose activity type could not be read"); break; }
          const p = pick(wf.nodes.filter((n) => n.kind === "activity" && n.subtype === "local" && n.name === name), summaryOf(e), `local:${name}`, `local activity ${name}`);
          if ("reason" in p) { miss(e, name, p.reason, p.candidates); break; }
          const r = touch(p.node.id, e.eventTime, p.match, true);
          r.status = a.failure ? "failed" : "completed";
          const err = failureText(a);
          if (err) r.lastError = err;
        } else result.ignored++;
        break;
      }

      default:
        result.ignored++;
    }
  }
  return result;
}
