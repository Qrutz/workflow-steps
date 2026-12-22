/**
 * Adapters: a mapping from call patterns to steps, so a wrapper SDK around Temporal is
 * read without forking the analyser. Temporal's own workflow API is built in.
 */

import type ts from "typescript";
import type { NodeKind } from "./ir.js";

export interface StepsConfig {
  /**
   * Modules whose exports ARE Temporal's workflow API (a wrapper that re-exports `sleep`,
   * `condition`, ...). `@temporalio/workflow` is always included.
   */
  temporalModules?: string[];
  /** Checked in order, before the built-in Temporal rules. The first match wins. */
  rules?: StepRule[];
  /** One-argument value wrappers whose name says nothing: `text(order.id)` reads as "id". */
  passthrough?: string[];
  /** How deep helper calls are followed. Default 16. */
  maxDepth?: number;
}

export interface RuleMatch {
  /** The module the callee's root identifier is imported from. */
  import?: string | string[];
  /**
   * The callee as a dotted path of IMPORTED names: `actions.*`, `human.approve`,
   * `objects.*.**.take`. `*` is one segment, `**` any number. Calls along the way are
   * skipped: `objects.order.where(x).take(5)` is `objects.order.where.take`.
   */
  name?: string;
  /** The callee as written in the source, same pattern syntax, no import check. */
  callee?: string;
}

/** Where a label comes from. An array is a fallback chain: the first that resolves. */
export type LabelSpec =
  | string                                   // fixed text; `$member` is the humanised last segment
  | { arg: number; prop?: string }           // a string or template argument, or one property of an object argument
  | { member: "words" | "verb-noun" }        // the last path segment: "Charge customer" / "Update order"
  | LabelSpec[];

export interface ArmsSpec {
  /** Arm labels when an `if` right after tests the result. */
  truthy: string;
  falsy: string;
  /** The property of the result the `if` must read (`r.ok`). Absent: the result itself. */
  via?: string;
}

export interface StepRule {
  match: RuleMatch | ((call: CallInfo) => boolean);
  kind?: NodeKind;
  subtype?: string;
  label?: LabelSpec;
  detail?: LabelSpec;
  /** The step's runtime identity (ids, overlay). Default: the last path segment. */
  name?: LabelSpec;
  arms?: ArmsSpec;
  /** The call ends the workflow (like continueAsNew). */
  terminal?: boolean;
  /** Not a step, and not looked into (logging, metrics). */
  ignore?: boolean;
  /** A wrapper around a step: its string argument labels the step in its other arguments. */
  wrapper?: { labelArg: number; accept?: (label: string, inner: { name?: string; callee?: string }) => boolean };
  /** A loop over a callback: a region around the callback's steps. `body` and `over` are argument indexes. */
  each?: { body: number; over?: number; parallel?: boolean; label?: LabelSpec; detail?: LabelSpec };
  /** Programmatic refinement. Return null to say "not a step after all". */
  build?: (call: CallInfo) => StepOverride | null | undefined | void;
}

export interface StepOverride {
  kind?: NodeKind;
  subtype?: string;
  label?: string;
  /** The label was written by a person for this step (it wins over a comment). */
  explicitLabel?: boolean;
  /** A comment above the call must not replace the label. */
  noCommentLabel?: boolean;
  detail?: string;
  name?: string;
  summary?: string;
  arms?: ArmsSpec;
  terminal?: boolean;
  /** The singular thing this step returns a list of ("product"): names a loop over its result. */
  noun?: string;
  /** For `each` rules: the region's label and detail. */
  eachLabel?: string;
  eachDetail?: string;
}

/** One segment of a callee chain. `args` is set when the segment was called. */
export interface ChainSegment {
  name: string;
  args?: readonly ts.Expression[];
  /** A computed member (`x[name]`). */
  dynamic?: boolean;
}

/** A call, as a rule sees it. */
export interface CallInfo {
  /** The module the root identifier is imported from; null when it has no declaration in the file. */
  module: string | null;
  /** The dotted path of imported names. */
  name: string;
  path: string[];
  /** The last path segment. */
  member: string;
  chain: ChainSegment[];
  args: readonly ts.Expression[];
  node: ts.CallExpression;
  /** The callee as written. */
  text: string;
  h: RuleHelpers;
}

/** Readers for arguments, so a rule does not have to walk the AST itself. */
export interface RuleHelpers {
  words(s: string): string;
  cap(s: string): string;
  clip(s: string, n: number): string;
  plural(s: string): string;
  kebab(s: string): string;
  verbNoun(member: string): string;
  /** Source text of a node. */
  text(e: ts.Node): string;
  /** A string or template as a person reads it: `Order ${id} late` → "Order {id} late". Null when it is neither. */
  template(e: ts.Expression | undefined): string | null;
  /** The noun an expression is about: `order["ship-via"]` → "ship via". */
  nameOf(e: ts.Expression): string;
  /** A literal's text, or the noun. */
  valueOf(e: ts.Expression): string;
  /** A property of an object literal argument. */
  prop(e: ts.Expression | undefined, key: string): ts.Expression | undefined;
  /** A static duration as text ("2 days"), through constants. */
  duration(e: ts.Expression | undefined): string | null;
  /** The expression a constant was initialised with, through aliases. */
  constOf(e: ts.Expression): ts.Expression;
  /** The callee chain of any expression (`objects.order.where(x)`), through constants. */
  chainOf(e: ts.Expression): { module: string | null; path: string[]; chain: ChainSegment[] } | null;
  /** Strip parentheses, `await`, `as`, `!`. */
  unwrap(e: ts.Expression): ts.Expression;
}

/** Match a dotted path against a pattern: `*` one segment, `**` any number, `a|b` alternatives in a segment. */
export function matchPath(pattern: string, path: readonly string[]): boolean {
  const pat = pattern.split(".");
  const go = (i: number, j: number): boolean => {
    if (i === pat.length) return j === path.length;
    const p = pat[i]!;
    if (p === "**") {
      for (let k = j; k <= path.length; k++) if (go(i + 1, k)) return true;
      return false;
    }
    if (j >= path.length) return false;
    if (p !== "*" && !p.split("|").includes(path[j]!)) return false;
    return go(i + 1, j + 1);
  };
  return go(0, 0);
}
