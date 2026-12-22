/**
 * An example adapter for a wrapper SDK built on Temporal, to show how far the config goes.
 * Rhetra is the author of workflow-steps, and `@rhetra/workflow` is Rhetra's own wrapper SDK.
 * You do not need it: the file is here to copy from.
 *
 * `@rhetra/workflow` is a workflow SDK built on Temporal: it re-exports Temporal's own
 * API (`sleep`, `condition`, `startChild`, ...) and adds its own durable calls
 * (`actions.*`, `objects.*`, `functions.*`, `modules.*`, `human.approve`, `forEach`).
 * Nothing in the analyser knows about it. Everything it needs is in this file:
 *
 *   workflow-steps src/workflows --config examples/rhetra.config.ts
 *
 * Simple rules are plain data. A rule that needs to read its arguments (a label built
 * from a `topic` property, a filter shown as text) uses `build`.
 */

import ts from "typescript";
import type { CallInfo, ChainSegment, StepOverride, StepRule, StepsConfig } from "workflow-steps";

const SDK = "@rhetra/workflow";

/** Optional hints the caller can pass in: nicer labels and slugs, and which callables call a model. */
export interface RhetraHints {
  actions?: Record<string, { slug: string; label?: string; model?: boolean }>;
  functions?: Record<string, { slug: string; label?: string; model?: boolean }>;
  types?: Record<string, { slug: string; label?: string }>;
}

/** `objects.order.where({..}).where({..})`: the type and the filters. */
function objectSet(chain: ChainSegment[] | undefined): { type: string; filters: ts.Expression[] } | null {
  if (!chain || chain.length < 2 || chain[0]!.name !== "objects") return null;
  const filters: ts.Expression[] = [];
  for (const seg of chain.slice(2)) {
    if (seg.name !== "where") return null;
    if (seg.args?.[0]) filters.push(seg.args[0]);
  }
  return { type: chain[1]!.name, filters };
}

function filterText(filters: ts.Expression[], h: CallInfo["h"]): string {
  const parts: string[] = [];
  for (const f of filters) {
    const o = h.unwrap(f);
    if (!ts.isObjectLiteralExpression(o)) continue;
    for (const p of o.properties) {
      if (!ts.isPropertyAssignment(p)) continue;
      const key = ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name) ? p.name.text : h.text(p.name);
      const v = h.unwrap(p.initializer);
      if (ts.isObjectLiteralExpression(v)) {
        const op = h.prop(v, "op");
        const val = h.prop(v, "value");
        parts.push(`${key} ${op ? h.valueOf(op) : "?"}${val ? ` ${h.valueOf(val)}` : ""}`);
      } else {
        const lit = ts.isStringLiteralLike(v) || ts.isNumericLiteral(v) ? v.text
          : v.kind === ts.SyntaxKind.TrueKeyword ? "true" : v.kind === ts.SyntaxKind.FalseKeyword ? "false" : null;
        parts.push(`${key} = ${lit ?? `{${h.nameOf(v)}}`}`);
      }
    }
  }
  return parts.join(", ");
}

/** What a `*Modify` action sets, when it is short enough to say. */
function paramsDetail(arg: ts.Expression | undefined, h: CallInfo["h"]): string | null {
  if (!arg) return null;
  const o = h.unwrap(arg);
  if (!ts.isObjectLiteralExpression(o)) return null;
  const parts: string[] = [];
  for (const p of o.properties) {
    if (!ts.isPropertyAssignment(p)) return null;
    const key = ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name) ? p.name.text : h.text(p.name);
    const v = h.constOf(p.initializer);
    if (ts.isStringLiteralLike(v) || ts.isNumericLiteral(v)) parts.push(`${key} = ${v.text}`);
    else if (ts.isBinaryExpression(v) && v.operatorToken.kind === ts.SyntaxKind.PlusToken) parts.push(`${key} + ${h.nameOf(v.right)}`);
    else parts.push(`${key} = {${h.nameOf(h.unwrap(p.initializer))}}`);
  }
  return parts.length > 0 && parts.length <= 3 ? parts.join(", ") : null;
}

export function rhetraConfig(hints: RhetraHints = {}): StepsConfig {
  const typeName = (member: string, h: CallInfo["h"]) => ({ word: h.words(member), label: hints.types?.[member]?.label ?? h.cap(h.words(member)) });

  const rules: StepRule[] = [
    // Not steps, and nothing to look into.
    { match: { import: SDK, name: "log.*" }, ignore: true },
    { match: { import: SDK, name: "tools.*" }, ignore: true },
    { match: { import: SDK, name: "nodeStatus|noteMiss|beginBlock|endBlock|compare|when|model|media" }, ignore: true },
    { match: { import: SDK, name: "functions.*.asTool" }, ignore: true },

    // expectOk(await actions.x(..), "Label"): the string is the step's label.
    { match: { callee: "expectOk" }, wrapper: { labelArg: 1, accept: (l, inner) => l.trim().length > 0 && !/^effect #\d/i.test(l) && l.trim() !== (inner.name ?? "") } },

    // actions.<member>(target, params?, opts?): the one write path.
    {
      match: { import: SDK, name: "actions.*" },
      kind: "activity", subtype: "action",
      arms: { via: "ok", truthy: "ok", falsy: "failed" },
      build: (c): StepOverride => {
        const h = c.h;
        const member = c.member;
        const hint = hints.actions?.[member];
        const slug = hint?.slug ?? h.kebab(member);
        const params = c.args[1];
        const propose = h.text(c.args[2] ?? c.args[0] ?? c.node).includes("propose");
        let label = h.verbNoun(member);
        let detail = slug;
        let subtype = "action";
        if (/^send-?notification$/.test(slug) || member === "sendNotification") {
          subtype = "notify";
          const topic = h.prop(params, "topic");
          const t = topic ? h.unwrap(topic) : undefined;
          label = t && ts.isStringLiteralLike(t) && !/@/.test(t.text) ? `Notify ${t.text}` : "Send notification";
          detail = h.template(h.prop(params, "title") ?? params) ?? slug;
        } else if (/^send-?email$/.test(slug) || member === "sendEmail") {
          subtype = "email";
          label = "Send email";
          const subj = h.prop(params, "subject");
          detail = (subj ? h.template(subj) ?? `{${h.nameOf(subj)}}` : null) ?? slug;
        } else if (/modify$/i.test(member)) {
          detail = paramsDetail(params, h) ?? slug;
        }
        if (propose) detail = `proposal · ${detail}`;
        return { subtype, label, detail, name: slug };
      },
    },

    // functions.<member>(inputs): a read-only callable. A logic-backed one spends a model.
    {
      match: { import: SDK, name: "functions.*" },
      kind: "activity",
      build: (c): StepOverride => {
        const hint = hints.functions?.[c.member];
        const slug = hint?.slug ?? c.h.kebab(c.member);
        return { subtype: hint?.model ? "model" : "function", label: hint?.label ?? c.h.cap(c.h.words(c.member)), detail: hint?.model ? `logic ${slug}` : `function ${slug}`, name: slug };
      },
    },

    // modules.<member>(inputs): a logic module, run as a child workflow.
    { match: { import: SDK, name: "modules.*" }, kind: "child", subtype: "module", label: { member: "words" }, build: (c) => ({ detail: `logic ${c.h.kebab(c.member)}`, name: c.h.kebab(c.member) }) },

    // objects.<type>[.where(..)].take(n) / .count(): a read. `.where()` alone is lazy, not a step.
    {
      match: { import: SDK, name: "objects.*.**.take|count" },
      kind: "activity", subtype: "read",
      build: (c): StepOverride | null => {
        const set = objectSet(c.chain.slice(0, -1));
        if (!set) return null;
        const h = c.h;
        const t = typeName(set.type, h);
        const limit = c.args[0] ? h.unwrap(c.args[0]) : undefined;
        const one = !!limit && ts.isNumericLiteral(limit) && limit.text === "1";
        const f = filterText(set.filters, h);
        return {
          label: c.member === "count" ? `Count ${h.plural(t.word)}` : `Find ${one ? t.word : h.plural(t.word)}`,
          detail: f ? `${t.label} where ${f}` : `every ${t.label}`,
          name: `${set.type}.${c.member}`,
          noun: t.word,
        };
      },
    },

    // forEach(set, fn, opts): a durable sweep, drawn as a loop around what `fn` does.
    {
      match: { import: SDK, name: "forEach" },
      each: { body: 1, over: 0 },
      subtype: "for-each",
      build: (c): StepOverride => {
        const h = c.h;
        const set = c.args[0] ? objectSet(h.chainOf(c.args[0])?.chain) : null;
        const opts = c.args[2];
        const conc = h.prop(opts, "concurrency");
        const max = h.prop(opts, "maxObjects");
        const f = set ? filterText(set.filters, h) : "";
        const bits = [f ? `where ${f}` : "", conc ? `${h.valueOf(conc)} at a time` : "", max ? `max ${h.valueOf(max)}` : ""].filter(Boolean);
        return { eachLabel: `For each ${set ? typeName(set.type, h).word : "object"}`, eachDetail: bits.join(" · ") || "every object" };
      },
    },

    // human.approve(label, opts): a person decides. The label is the question.
    {
      match: { import: SDK, name: "human.approve" },
      kind: "wait", subtype: "approval",
      arms: { truthy: "approved", falsy: "rejected" },
      build: (c): StepOverride => {
        const lbl = c.h.template(c.args[0]);
        const timeout = c.h.duration(c.h.prop(c.args[1], "timeout"));
        return {
          label: lbl ?? "Approval", explicitLabel: lbl !== null, noCommentLabel: true, name: "approve",
          detail: `approval in the Inbox${timeout ? ` · times out after ${timeout.replace(/^up to /, "")}` : ""}`,
        };
      },
    },

    // generateText / generateObject from the `ai` package: a model call.
    {
      match: { import: "ai", name: "generateText|generateObject" },
      kind: "activity", subtype: "model",
      build: (c): StepOverride => {
        const o = c.args[0];
        const m = c.h.prop(o, "model");
        const mc = m ? c.h.unwrap(m) : undefined;
        const mid = mc && ts.isCallExpression(mc) ? mc.arguments[0] : undefined;
        const detail = [mid && ts.isStringLiteralLike(mid) ? mid.text : "platform model", c.h.prop(o, "tools") ? "with tools" : null].filter(Boolean).join(" · ");
        return { label: c.member === "generateObject" ? "Ask the model (typed)" : "Ask the model", detail, name: c.member };
      },
    },
  ];

  return {
    // The SDK re-exports Temporal's workflow API under its own name.
    temporalModules: [SDK],
    rules,
    // Value wrappers these modules use everywhere: text(order.id) is about "id".
    passthrough: ["text", "num", "hoisted"],
  };
}

export default rhetraConfig();
