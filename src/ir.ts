/**
 * The step graph: what the analyser emits and every output reads. Plain JSON, no
 * layout, documented in docs/ir.md and schema/ir.schema.json.
 */

export const IR_VERSION = "1.2";

/** What a node is. A closed set; `subtype` is free and is where adapters put their own words. */
export type NodeKind =
  | "start"            // the workflow function's entry
  | "activity"         // an activity or local activity (subtype "local"), or an adapter's durable call
  | "child"            // a child workflow started or run
  | "timer"            // sleep
  | "wait"             // condition, a Trigger, a child's result, an adapter's approval
  | "signal"           // a message sent to another workflow (subtype "cancel" for a cancel request)
  | "decision"         // an if / switch / ternary that changes which steps run
  | "marker"           // a version gate (patched / deprecatePatch), or a recursive call (subtype "repeat")
  | "continue-as-new"  // ends this execution and starts the next one
  | "end"              // an arm that ends: return, fail, break, continue
  | "unknown";         // looks like a step, cannot be resolved statically. Drawn, never guessed.

/** Where a label came from. `derived` means nobody wrote it: it was read off an identifier. */
export type LabelSource = "summary" | "comment" | "adapter" | "derived";

/**
 * Why something could not be resolved statically.
 *   computed-name      the activity, member or message name is a run-time value
 *   unresolved-import  a called function comes from a project file that could not be read
 *   depth-limit        helper calls nested deeper than the analyser follows
 *   query-step         a step inside a query handler, which Temporal does not allow
 *   unresolved-handler a setHandler whose definition is not a visible defineSignal / defineUpdate / defineQuery
 *   opaque-call        an awaited call (or a list of closures) the analyser cannot follow: a function passed in,
 *                      a package import, a class member. It may run steps; nothing proves it does not.
 */
export type UnknownCode = "computed-name" | "unresolved-import" | "depth-limit" | "query-step" | "unresolved-handler" | "opaque-call";

export interface Unknown { code: UnknownCode; message: string }

export interface Loc {
  /** Path relative to the analysis root, forward slashes. */
  file: string;
  /** 1-based, inclusive. */
  line: number;
  endLine: number;
}

/**
 * The call expression a node stands for, as `[pos, end)` character offsets, and the helper
 * calls the analyser inlined on the way to it (outermost first). A node has more than one
 * when several calls were folded into it. This is what a build-time transform needs to hand
 * each call its node id.
 */
export interface Site {
  file: string;
  pos: number;
  end: number;
  via: Array<{ file: string; pos: number; end: number; fnPos: number; ref?: boolean }>;
}

export interface StepNode {
  id: string;
  kind: NodeKind;
  subtype?: string;
  label: string;
  labelSource: LabelSource;
  /** Line two: the one fact (the condition, what it waits for, the workflow type). */
  detail?: string;
  /** The runtime identity when it is static: activity type, child workflow type, signal name, patch id. */
  name?: string;
  /** The static `summary` option of the call, when it has one. The overlay matches on it. */
  summary?: string;
  /** A static timer duration or wait timeout, in milliseconds. */
  durationMs?: number;
  /** A wait that starts a timer (a `condition` with a timeout), whether or not the duration is static. */
  timeout?: true;
  /** Named ways out, for a node with more than one (decision, wait with timeout, approval). */
  arms?: Array<{ id: string; label: string; region?: string }>;
  /** Signals and updates whose handlers write what this wait reads. */
  waitsFor?: string[];
  /** Why this node is `unknown`. */
  unknown?: Unknown;
  /** Innermost region. Absent at the top level of the workflow. */
  region?: string;
  loc: Loc;
  sites?: Site[];
}

export type RegionKind =
  | "arm"           // one arm of a decision or of a parallel/race fork
  | "loop"          // a loop whose body holds a step; never unrolled
  | "parallel"      // Promise.all / allSettled, or a parallel map
  | "race"          // Promise.race / any
  | "try"           // the steps a compensation guards
  | "compensation"  // a catch (or finally) that holds steps: subtype "on-cancel" or "on-error"
  | "scope"         // a CancellationScope: subtype "non-cancellable" | "cancellable" | "with-timeout"
  | "handler"       // the body of a signal or update handler that holds steps
  | "group";        // the steps of one helper function, where it was called

export interface Region {
  id: string;
  kind: RegionKind;
  subtype?: string;
  label: string;
  detail?: string;
  parent?: string;
  /** Ordered node and region ids directly inside. Arm regions are listed by their node or fork, not here. */
  children: string[];
  /** `arm`: the decision node or the parallel/race region it belongs to. `compensation`: the `try` region it guards. `handler`: the handler id. */
  of?: string;
  loc: Loc;
}

export interface Edge {
  id: string;
  from: string;
  to: string;
  /** The arm of `from` this edge leaves by. */
  arm?: string;
  label?: string;
  /** `loop-back`: continue-as-new returning to the start, or the end of a loop round returning to the loop's first step (id ends in `~next`). Everything else is `flow`. */
  kind: "flow" | "loop-back";
}

export interface Handler {
  id: string;
  kind: "signal" | "query" | "update";
  /** The message name. "*" for a default handler; absent when it is computed. */
  name?: string;
  /** The handler region, when its body holds steps. */
  region?: string;
  /** Why the name could not be read. */
  unknown?: Unknown;
  loc: Loc;
}

export interface Workflow {
  /** The exported function's name. */
  name: string;
  /** The first sentence of the comment directly above it. */
  title?: string;
  loc: Loc;
  /** Ordered ids of the top-level nodes and regions: the main line. */
  body: string[];
  nodes: StepNode[];
  regions: Region[];
  edges: Edge[];
  handlers: Handler[];
}

export interface Diagnostic {
  severity: "info" | "warning";
  message: string;
  file?: string;
  line?: number;
}

export interface StepsIR {
  irVersion: string;
  generator: { name: string; version: string };
  workflows: Workflow[];
  diagnostics: Diagnostic[];
}
