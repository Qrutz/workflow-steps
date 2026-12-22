// The package's checks. Read-only, offline, no database, no Temporal server.
//
//   npm test                 run
//   npm run test:update      rewrite the golden IR and Mermaid snapshots
//
// One group per promise the README makes: every Temporal construct is read, the rules
// that keep a diagram at "steps, not statements" hold, ids survive unrelated edits, the
// outputs are valid, and the overlay never guesses.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { analyseSource, check as checkIR, overlay, toMermaid, toJSON, withStepSummary, matchPath, parseDuration, IR_VERSION } from "../src/index.js";
import type { StepNode, StepsConfig, StepsIR, Workflow, HistoryEvent } from "../src/index.js";
import { analyseFiles, loadConfig } from "../src/node.js";
import rhetra from "../examples/rhetra.config.js";
import { check, done, lintMermaid, note, section, validate } from "./harness.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const update = process.argv.includes("--update");

// ─── Helpers ─────────────────────────────────────────────────────────────────────

const PRELUDE = `import { proxyActivities, proxyLocalActivities, sleep, condition, defineSignal, defineUpdate, defineQuery, setHandler, setDefaultSignalHandler, executeChild, startChild, getExternalWorkflowHandle, continueAsNew, CancellationScope, isCancellation, patched, deprecatePatch, Trigger, ApplicationFailure, allHandlersFinished, workflowInfo, log } from "@temporalio/workflow";
import type * as activities from "./activities";
const { charge, refund, ship, notify, audit } = proxyActivities<typeof activities>({ startToCloseTimeout: "1 minute" });
const acts = proxyActivities<typeof activities>({ startToCloseTimeout: "1 minute" });`;

/** One workflow function `main` written against plain Temporal. */
const inlineOrphans: string[] = [];
const inlineIdle: string[] = [];
/** Decisions whose arms all lead to the same place: they change nothing about which steps run. */
function idleDecisions(w: Workflow): string[] {
  return w.nodes.filter((n) => n.kind === "decision").filter((n) => { const out = w.edges.filter((e) => e.from === n.id); return out.length >= 2 && new Set(out.map((e) => e.to)).size === 1; }).map((n) => n.id);
}
function ir(body: string, prelude = "", files: Record<string, string> = {}, config?: StepsConfig): StepsIR {
  const out = analyseSource(`${PRELUDE}\n${prelude}\nexport async function main(input: any) {\n${body}\n}`, { files, ...(config ? { config } : {}) });
  for (const w of out.workflows) for (const id of orphans(w)) inlineOrphans.push(`${id} in: ${body.slice(0, 80)}`);
  for (const w of out.workflows) for (const id of idleDecisions(w)) inlineIdle.push(`${id} in: ${body.slice(0, 80)}`);
  return out;
}
function one(body: string, prelude = "", files: Record<string, string> = {}): Workflow {
  return ir(body, prelude, files).workflows[0]!;
}
const steps = (w: Workflow): StepNode[] => w.nodes.filter((n) => n.kind !== "start" && n.kind !== "end");
const labels = (w: Workflow) => steps(w).map((n) => n.label);
const kinds = (w: Workflow) => steps(w).map((n) => n.kind);
const has = (w: Workflow, kind: string, subtype?: string) => w.nodes.some((n) => n.kind === kind && (subtype === undefined || n.subtype === subtype));
const region = (w: Workflow, kind: string) => w.regions.filter((r) => r.kind === kind);
const ids = (w: Workflow) => w.nodes.map((n) => n.id);
const arms = (n: StepNode | undefined) => n?.arms?.map((a) => a.label).join("/");

/** A workflow written against the Rhetra SDK, read with the example adapter. */
function rh(body: string, prelude = ""): Workflow {
  const src = `import { actions, objects, human, sleep, forEach, condition, defineSignal, setHandler, startChild, continueAsNew, CancellationScope, isCancellation, log } from "@rhetra/workflow";
${prelude}
export async function main(run: Run<Order>) {
${body}
}`;
  return analyseSource(src, { config: rhetra, workflows: ["main"] }).workflows[0]!;
}

/** The original's `type` as this package's kind/subtype. */
const TYPE_MAP: Record<string, string> = {
  read: "activity/read", action: "activity/action", notify: "activity/notify", email: "activity/email", function: "activity/function", model: "activity/model",
  module: "child/module", approval: "wait/approval", sleep: "timer", wait: "wait", child: "child", signal: "signal", continue: "continue-as-new",
  decision: "decision/if", switch: "decision/switch", end: "end", unknown: "unknown", repeat: "marker/repeat",
};
const CONTAINER_MAP: Record<string, string> = { "for-each": "loop", loop: "loop", parallel: "parallel", "on-stop": "compensation/on-cancel", "on-error": "compensation/on-error", group: "group", handler: "handler" };


// ─── Activities ──────────────────────────────────────────────────────────────────

section("activities");
{
  const w = one(`await charge(input.id); await acts.ship(input.id); const pay = acts.refund; await pay(input.id);`);
  check("a destructured activity is a step named by the activity", steps(w)[0]?.kind === "activity" && steps(w)[0]?.name === "charge" && steps(w)[0]?.label === "Charge", steps(w)[0]);
  check("a namespaced proxy call is the same kind of step", steps(w)[1]?.name === "ship" && steps(w)[1]?.label === "Ship", steps(w)[1]);
  check("an alias of a proxy member is followed", steps(w)[2]?.name === "refund", steps(w)[2]);

  const renamed = one(`await chargeCard(1); await send(2);`, `const { charge: chargeCard } = proxyActivities<typeof activities>({ startToCloseTimeout: "1m" });\nconst { ship: send } = acts;`);
  check("a renamed destructure keeps the activity's real name", renamed.nodes.some((n) => n.name === "charge") && renamed.nodes.some((n) => n.name === "ship"), steps(renamed));

  const local = one(`await quick.audit(1);`, `const quick = proxyLocalActivities<typeof activities>({ startToCloseTimeout: "5s" });`);
  check("proxyLocalActivities gives a local activity", steps(local)[0]?.kind === "activity" && steps(local)[0]?.subtype === "local", steps(local)[0]);

  const opts = one(`await charge.executeWithOptions({ summary: "Charge the card", startToCloseTimeout: "10s" }, [input.id]);\n  await acts.ship.executeWithOptions(withStepSummary("Hand to the carrier"), [input.id]);`);
  check("a per-call summary is the label", steps(opts)[0]?.label === "Charge the card" && steps(opts)[0]?.labelSource === "summary" && steps(opts)[0]?.summary === "Charge the card", steps(opts)[0]);
  check("withStepSummary is read as a summary", steps(opts)[1]?.label === "Hand to the carrier" && steps(opts)[1]?.summary === "Hand to the carrier" && steps(opts)[1]?.name === "ship", steps(opts)[1]);

  const shared = one(`await tagged.charge(1);`, `const tagged = proxyActivities<typeof activities>({ startToCloseTimeout: "1m", summary: "billing" });`);
  check("a proxy-level summary is recorded but is not the label", steps(shared)[0]?.summary === "billing" && steps(shared)[0]?.label === "Charge", steps(shared)[0]);

  const labelled = one(`// Take the payment\n  await charge(1);\n  await ship(1); // Hand over the parcel\n  // A long explanation of why this refund exists that is not a label at all, clearly\n  // @step Give the money back\n  await refund(1);\n  await notify(1);`);
  check("a one-line comment above is the label", labels(labelled)[0] === "Take the payment" && steps(labelled)[0]?.labelSource === "comment", labels(labelled));
  check("a trailing comment is the label", labels(labelled)[1] === "Hand over the parcel", labels(labelled));
  check("// @step wins inside a longer comment block", labels(labelled)[2] === "Give the money back", labels(labelled));
  check("no summary, no comment: derived from the identifier", labels(labelled)[3] === "Notify" && steps(labelled)[3]?.labelSource === "derived", labels(labelled));

  const noise = one(`log.info("x"); const total = input.a * 2; const s = \`\${total}\`; workflowInfo(); await charge(s);`);
  check("math, strings and logging are not nodes", steps(noise).length === 1, labels(noise));

  const viaNs = analyseSource(`import * as wf from "@temporalio/workflow";\nconst a = wf.proxyActivities<any>({ startToCloseTimeout: "1m" });\nexport async function main() { await a.charge(); await wf.sleep("1 hour"); }`).workflows[0]!;
  check("a namespace import of the SDK is followed", kinds(viaNs).join(",") === "activity,timer", kinds(viaNs));

  const foreign = analyseSource(`import { sleep } from "some-delay-lib";\nimport { proxyActivities } from "@temporalio/workflow";\nconst { a } = proxyActivities<any>({});\nexport async function main() { await sleep(5); await a(); }`).workflows[0]!;
  check("a function of the same name from another package is not a timer: awaited, it is unknown", kinds(foreign).join(",") === "unknown,activity" && steps(foreign)[0]?.unknown?.code === "opaque-call", kinds(foreign));

  const shadow = one(`await sleep(5); await charge(1);`, `async function sleep(n: number) { return n; }`);
  check("a local function shadows the SDK name", kinds(shadow).join(",") === "activity", kinds(shadow));
}

// ─── Children and messages sent ──────────────────────────────────────────────────

section("child workflows and messages to other workflows");
{
  const w = one(`await executeChild(shipOrder, { args: [1], staticSummary: "Ship it" });\n  const h = await startChild("billing.invoice", { args: [1] });\n  await h.result();\n  await h.signal(nudge);\n  await getExternalWorkflowHandle("other").signal("poke", 1);\n  await getExternalWorkflowHandle("other").cancel();`,
    `async function shipOrder(n: number) { await ship(n); }\nconst nudge = defineSignal("nudge");`);
  const s = steps(w);
  check("executeChild is a child, named by the workflow function", s[0]?.kind === "child" && s[0]?.name === "shipOrder" && s[0]?.subtype === "execute", s[0]);
  check("a child's staticSummary is its label", s[0]?.label === "Ship it" && s[0]?.summary === "Ship it", s[0]);
  check("startChild by type string", s[1]?.kind === "child" && s[1]?.name === "billing.invoice" && s[1]?.label === "Start invoice", s[1]);
  check("handle.result() waits for the child", s[2]?.kind === "wait" && s[2]?.subtype === "child-result", s[2]);
  check("a signal to a child names the signal", s[3]?.kind === "signal" && s[3]?.name === "nudge", s[3]);
  check("a signal to an external workflow", s[4]?.kind === "signal" && s[4]?.name === "poke" && /another workflow/.test(s[4]?.detail ?? ""), s[4]);
  check("a cancel of an external workflow", s[5]?.kind === "signal" && s[5]?.subtype === "cancel", s[5]);

  const every = one(`const hs = []; for (const p of input.parcels) hs.push(await startChild("shipment", { args: [p] })); await Promise.all(hs.map((h) => h.result()));`);
  check("waiting for every child is one node", steps(every).filter((n) => n.kind === "wait").length === 1 && labels(every).includes("Wait for every child"), labels(every));

  const dyn = one(`await executeChild(input.kind === "a" ? "typeA" : "typeB", {});`);
  check("a child whose type is computed is still a child, without a name", steps(dyn)[0]?.kind === "child" && steps(dyn)[0]?.name === undefined, steps(dyn)[0]);
}

// ─── Timers and waits ────────────────────────────────────────────────────────────

section("timers and waits");
{
  const t = one(`await sleep("2 days"); await sleep(30_000); await sleep(WINDOW); await sleep(input.ms); await sleep("1h", { summary: "Cool off" });`, `const WINDOW = "45 minutes";`);
  check("sleep says how long", labels(t).slice(0, 3).join("|") === "Wait 2 days|Wait 30 s|Wait 45 minutes", labels(t));
  check("a static duration is recorded in milliseconds", steps(t)[0]?.durationMs === 172_800_000 && steps(t)[2]?.durationMs === 2_700_000, steps(t).map((n) => n.durationMs));
  check("a computed duration is not guessed", steps(t)[3]?.durationMs === undefined && steps(t)[3]?.label === "Wait, time computed", steps(t)[3]);
  check("a timer's summary is its label", steps(t)[4]?.label === "Cool off" && steps(t)[4]?.summary === "Cool off", steps(t)[4]);

  const w = one(`let decision: string | null = null; setHandler(decide, (d) => { decision = d; });\n  const answered = await condition(() => decision !== null, "3 days");\n  if (!answered) { await notify("late"); }`, `const decide = defineSignal<[string]>("decide");`);
  const wn = w.nodes.find((n) => n.kind === "wait");
  check("a wait names the message whose handler it waits on", wn?.label === "Wait for decide" && wn?.waitsFor?.join() === "decide", wn);
  check("a wait with a timeout is a race: received / timed out", arms(wn) === "received/timed out" && !has(w, "decision"), wn?.arms);
  check("the wait is marked as starting a timer", wn?.timeout === true && wn?.durationMs === 259_200_000, wn);

  const fail = one(`let ok = false; setHandler(go, () => { ok = true; });\n  if (!(await condition(() => ok, "1 hour"))) throw ApplicationFailure.nonRetryable("too late");\n  await charge(1);`, `const go = defineSignal("go");`);
  const fw = fail.nodes.find((n) => n.kind === "wait");
  check("a timeout that fails the run is an outcome of the wait, and drawn", arms(fw) === "received/timed out" && fail.nodes.some((n) => n.kind === "end" && n.subtype === "fail"), fail.nodes.map((n) => n.label));

  const plain = one(`let ok = false; setHandler(go, () => { ok = true; }); await condition(() => ok); await charge(1);`, `const go = defineSignal("go");`);
  check("a wait without a timeout has one way out", plain.nodes.find((n) => n.kind === "wait")?.arms === undefined, plain.nodes.find((n) => n.kind === "wait"));

  const hk = one(`await charge(1); await condition(allHandlersFinished);`);
  check("waiting for handlers to finish is a wait, written by reference or as an arrow", labels(hk).join() === "Charge,Wait until all handlers finished" && labels(one(`await condition(() => allHandlersFinished());`)).join() === "Wait until all handlers finished", labels(hk));

  const tr = one(`const paid = new Trigger<void>(); setHandler(go, () => paid.resolve());\n  await paid;\n  await Promise.race([paid, sleep("1 day")]);`, `const go = defineSignal("go");`);
  check("awaiting a Trigger is a wait", steps(tr)[0]?.kind === "wait" && steps(tr)[0]?.subtype === "trigger" && steps(tr)[0]?.label === "Wait for paid", steps(tr)[0]);
  check("a Trigger raced against a timer is a race region with both", region(tr, "race").length === 1 && steps(tr).filter((n) => n.region?.startsWith(region(tr, "race")[0]!.id)).length === 2, tr.regions);
}

// ─── Handlers ────────────────────────────────────────────────────────────────────

section("signal, update and query handlers");
{
  const w = one(`let plan = "a"; let stop = false;
  setHandler(stopSignal, () => { stop = true; });
  setHandler(planQuery, () => plan);
  setHandler(changePlan, async (next: string) => { await audit(next); if (next === "pro") { await notify(next); } plan = next; return plan; });
  await charge(1);
  await condition(() => stop);`, `const stopSignal = defineSignal("stop"); const planQuery = defineQuery<string>("plan"); const changePlan = defineUpdate<string, [string]>("changePlan");`);
  check("handlers are a band beside the flow, in the order registered", w.handlers.map((h) => `${h.kind} ${h.name}`).join(", ") === "signal stop, query plan, update changePlan", w.handlers);
  check("a handler is not a node on the main line", !w.body.some((id) => /handler/.test(id)) && labels(w).filter((l) => /setHandler/.test(l)).length === 0);
  const lane = region(w, "handler")[0];
  check("a handler whose body holds steps gets its own region", !!lane && w.handlers[2]?.region === lane.id && lane.label === "When told change plan", lane);
  check("the handler's steps live in that region, decisions included", w.nodes.filter((n) => n.region?.startsWith(lane?.id ?? "?")).map((n) => n.label).join("|") === "Audit|Next is pro?|Notify", w.nodes.filter((n) => n.region?.startsWith(lane?.id ?? "?")).map((n) => n.label));
  check("a handler with no steps has no region", w.handlers[0]?.region === undefined && w.handlers[1]?.region === undefined);
  check("no edge joins a handler to the main line", w.edges.every((e) => e.from.startsWith(lane!.id) === e.to.startsWith(lane!.id) || (!e.from.includes("/handler:") && !e.to.includes("/handler:"))), w.edges.map((e) => e.id));

  const laneIds = (x: Workflow) => x.nodes.filter((n) => n.id.includes("/handler:")).map((n) => n.id);
  const more = one(`let plan = "a"; let stop = false;
  setHandler(stopSignal, () => { stop = true; });
  setHandler(planQuery, () => plan);
  setHandler(changePlan, async (next: string) => { await audit(next); if (next === "pro") { await notify(next); } plan = next; return plan; });
  await audit(0); await notify(0);
  await charge(1);
  await condition(() => stop);`, `const stopSignal = defineSignal("stop"); const planQuery = defineQuery<string>("plan"); const changePlan = defineUpdate<string, [string]>("changePlan");`);
  check("a step added to the main line moves no id inside a handler", JSON.stringify(laneIds(w)) === JSON.stringify(laneIds(more)) && laneIds(w).length === 3, [laneIds(w), laneIds(more)]);

  const computed = one(`setHandler(defs[input.kind], () => {}); setHandler(defineSignal(input.name), () => {}); setDefaultSignalHandler(() => {});`, `const defs: any = {};`);
  check("a handler whose definition is computed is listed as unknown, with the reason", computed.handlers.filter((h) => h.unknown).length === 2 && computed.handlers[0]?.unknown?.code === "unresolved-handler" && computed.handlers[1]?.unknown?.code === "computed-name", computed.handlers);
  check("a default handler is listed as *", computed.handlers.some((h) => h.name === "*" && h.kind === "signal"), computed.handlers);

  const impure = one(`setHandler(q, async () => { await charge(1); return 1; });`, `const q = defineQuery<number>("total");`);
  check("a step inside a query handler is unknown: queries cannot run steps", impure.nodes.some((n) => n.kind === "unknown" && n.unknown?.code === "query-step"), impure.nodes);

  const inHelper = one(`let n = 0; wire(() => { n++; }); await condition(() => n > 0, "1 day");`, `const bump = defineSignal("bump");\nfunction wire(onBump: () => void) { setHandler(bump, onBump); }`);
  check("a handler registered inside a helper is still listed", inHelper.handlers.some((h) => h.name === "bump"), inHelper.handlers);
}

// ─── Structure ───────────────────────────────────────────────────────────────────

section("decisions: only where they change which steps run");
{
  const withSteps = one(`if (input.freight > 100) { await charge(1); }`);
  const d = withSteps.nodes.find((n) => n.kind === "decision");
  check("an if with a step in an arm is a decision", !!d && d.label === "Freight over 100?" && arms(d) === "yes/no", d);
  check("its line two keeps the operands and the operator", d?.detail === "{freight} > 100", d?.detail);

  const noSteps = one(`let x = 0; if (input.freight > 100) { x = 1; } else { x = 2; } await charge(x);`);
  check("an if with no step in either arm is invisible", !has(noSteps, "decision"), labels(noSteps));

  const throwOnly = one(`const r = await charge(1); if (!r.ok) throw new Error(r.error); if (input.bad) throw ApplicationFailure.nonRetryable("bad input");`);
  check("a guard that only throws is invisible", !has(throwOnly, "decision") && !throwOnly.nodes.some((n) => n.subtype === "fail"), throwOnly.nodes.map((n) => n.label));

  const guard = one(`if (input.status !== "open") return; await charge(1);`);
  check("an early return is a decision whose arm ends", guard.nodes.find((n) => n.kind === "decision")?.label === "Status is open?" && has(guard, "end", "return"), guard.nodes.map((n) => n.label));

  const failArm = one(`if (input.total > 100) { await notify("big"); throw ApplicationFailure.create({ message: "too big" }); } await charge(1);`);
  check("an arm with a step that then throws ends in Fail", failArm.nodes.some((n) => n.kind === "end" && n.subtype === "fail" && n.label === "Fail"), failArm.nodes.map((n) => n.label));

  const sw = one(`switch (input.country) { case "SE": await ship(1); break; case "DE": case "AT": await charge(1); break; default: break; }`);
  check("a switch names its cases, fallthrough merged", arms(sw.nodes.find((n) => n.subtype === "switch")) === "SE/DE, AT/else", sw.nodes.find((n) => n.subtype === "switch"));

  const chain = one(`const c = input.mood; if (c === "up") { await ship(1); } if (c === "down") { await ship(1); } if (c === "flat") { await charge(1); }`);
  const cs = chain.nodes.filter((n) => n.subtype === "switch");
  check("consecutive ifs on one value read as one switch, identical arms merged", cs.length === 1 && arms(cs[0]) === "up, down/flat/else", cs.map(arms));

  const tern = one(`const x = input.big ? await charge(1) : await refund(1);`);
  check("a ternary whose arms hold steps is a decision", has(tern, "decision") && steps(tern).filter((n) => n.kind === "activity").length === 2, kinds(tern));

  const armRegions = one(`if (input.a) { await charge(1); await ship(1); } else { await refund(1); }`);
  const dn = armRegions.nodes.find((n) => n.kind === "decision")!;
  check("each arm with steps is an arm region the node points at", dn.arms?.every((a) => !!a.region && armRegions.regions.some((r) => r.id === a.region && r.kind === "arm" && r.of === dn.id)) === true, dn.arms);
}

section("loops, parallel, race");
{
  const loop = one(`for (const line of input.lines) { await charge(line); await ship(line); }`);
  check("a loop with steps is one region, never unrolled", region(loop, "loop").length === 1 && region(loop, "loop")[0]!.label === "For each line" && steps(loop).length === 2, loop.regions);
  check("a loop has one edge back from its last step to its first, marked loop-back", loop.edges.filter((e) => e.kind === "loop-back").length === 1 && loop.edges.some((e) => e.kind === "loop-back" && e.id.endsWith("~next") && e.from === steps(loop)[1]!.id && e.to === steps(loop)[0]!.id) && toMermaid(loop).includes('-.->|"next round"|'), loop.edges.map((e) => e.id));
  const empty = one(`let total = 0; for (const l of input.lines) { total += l.q; } await charge(total);`);
  check("a loop without steps is invisible", empty.regions.length === 0, empty.regions);
  const wh = one(`while (input.left > 0) { await charge(1); }\n  for (;;) { const ok = await condition(() => input.go, "1 day"); if (!ok) break; await ship(1); }`);
  check("while and for(;;) are loop regions", region(wh, "loop").map((r) => r.subtype).join(",") === "while,repeat" && has(wh, "end", "break"), wh.regions);

  const fork = one(`await Promise.all([charge(1), ship(1)]);`);
  check("Promise.all over steps is a parallel region with one arm each", region(fork, "parallel").length === 1 && region(fork, "arm").filter((r) => r.of === region(fork, "parallel")[0]!.id).length === 2, fork.regions);
  check("both arms start from the node before and join at the node after", fork.edges.filter((e) => e.from.endsWith("/start")).length === 2, fork.edges.map((e) => e.id));
  const settled = one(`await Promise.allSettled([charge(1), ship(1), refund(1)]);`);
  check("Promise.allSettled is parallel too", region(settled, "parallel").length === 1 && steps(settled).length === 3);
  const race = one(`await Promise.race([charge(1), sleep("10 seconds")]); await Promise.any([ship(1), ship(2)]);`);
  check("Promise.race and Promise.any are race regions", region(race, "race").length === 2 && region(race, "race")[0]!.label === "First to finish", race.regions);
  const map = one(`await Promise.all(input.items.map((item) => charge(item)));`);
  check("Promise.all over a map is a parallel loop", region(map, "parallel")[0]?.subtype === "each" && region(map, "parallel")[0]?.label === "For each item, in parallel", map.regions);
  const pool = one(`const queue = [...input.lines]; const worker = async () => { while (queue.length > 0) { await executeChild("line", { args: [queue.shift()] }); } };\n  await Promise.all(Array.from({ length: 4 }, worker));`);
  check("a pool of workers is one parallel region", region(pool, "parallel")[0]?.subtype === "pool" && /4 at a time/.test(region(pool, "parallel")[0]?.label ?? "") && has(pool, "child"), pool.regions);
}

section("try / catch, cancellation scopes, compensation");
{
  const quiet = one(`try { await charge(1); } catch (e) { log.warn("x"); }`);
  check("a catch with no steps is invisible", quiet.regions.length === 0 && steps(quiet).length === 1, quiet.regions);

  const saga = one(`await charge(1);\n  try { await ship(1); await notify(1); } catch (err) { await refund(1); throw err; }`);
  const tryR = region(saga, "try")[0];
  const comp = region(saga, "compensation")[0];
  check("a catch that holds steps is a compensation region", comp?.subtype === "on-error" && comp?.label === "If a step fails", comp);
  check("it points at the try region it guards", !!tryR && comp?.of === tryR.id && saga.nodes.filter((n) => n.region === tryR.id).map((n) => n.label).join() === "Ship,Notify", [tryR, comp]);
  check("the compensation is not wired into the main line by an edge", saga.edges.every((e) => !e.to.startsWith(comp!.id) || e.from.startsWith(comp!.id) || comp!.children.includes(e.from)), saga.edges.map((e) => e.id));

  const stop = one(`try { await charge(1); await ship(1); } catch (err) { if (!isCancellation(err)) throw err; await CancellationScope.nonCancellable(async () => { await refund(1); }); throw err; }`);
  check("a catch that only lets a cancellation through is an on-cancel compensation", region(stop, "compensation")[0]?.subtype === "on-cancel" && region(stop, "scope")[0]?.subtype === "non-cancellable" && region(stop, "scope")[0]?.parent === region(stop, "compensation")[0]!.id && steps(stop).some((n) => n.label === "Refund" && n.region === region(stop, "scope")[0]!.id), stop.regions);

  const mixed = one(`try { await charge(1); await ship(1); } catch (err) { if (isCancellation(err)) { await refund(1); } await notify(1); throw err; }`);
  check("a catch that also handles failures is on-error, with the cancellation test as a decision inside", region(mixed, "compensation")[0]?.subtype === "on-error" && mixed.nodes.some((n) => n.kind === "decision" && n.region === region(mixed, "compensation")[0]!.id), mixed.regions);

  const single = one(`try { await charge(1); } catch (e) { await notify(e); }`);
  check("around a single step the catch is that step's on-error arm", arms(steps(single)[0]) === "ok/on error" && region(single, "try").length === 0, steps(single)[0]);

  const fin = one(`try { await charge(1); } finally { await audit(1); }`);
  check("a finally with steps follows the flow", labels(fin).join() === "Charge,Audit", labels(fin));

  const scopes = one(`await CancellationScope.nonCancellable(async () => { await refund(1); });\n  await CancellationScope.withTimeout("5 minutes", async () => { await ship(1); });\n  await CancellationScope.cancellable(async () => { await charge(1); });\n  await new CancellationScope({ cancellable: false }).run(() => notify(1));`);
  check("cancellation scopes are regions that say what they change", region(scopes, "scope").map((r) => r.subtype).join(",") === "non-cancellable,with-timeout,cancellable,non-cancellable" && region(scopes, "scope")[1]!.label === "Within 5 minutes", region(scopes, "scope"));
}

section("continue-as-new and version gates");
{
  const can = one(`await charge(1); if (workflowInfo().continueAsNewSuggested) { await continueAsNew<typeof main>(input); } await ship(1);`);
  const cn = can.nodes.find((n) => n.kind === "continue-as-new");
  check("continueAsNew ends its arm", !!cn && can.edges.filter((e) => e.from === cn.id && e.kind === "flow").length === 0, can.edges.map((e) => e.id));
  check("and loops back to the start, as a loop-back edge", can.edges.some((e) => e.from === cn?.id && e.to === "main/start" && e.kind === "loop-back"), can.edges);
  check("the history-length test reads as a question", can.nodes.find((n) => n.kind === "decision")?.label === "History long?", can.nodes.find((n) => n.kind === "decision"));

  const v = one(`deprecatePatch("old-thing");\n  if (patched("new-route")) { await ship(1); } else { await charge(1); }\n  const fast = patched("fast-path"); if (fast) await notify(1);`);
  const gates = v.nodes.filter((n) => n.kind === "marker");
  check("deprecatePatch is a small marker", gates[0]?.subtype === "deprecate-patch" && gates[0]?.name === "old-thing", gates[0]);
  check("if (patched(..)) is one gate with patched / original arms", gates[1]?.name === "new-route" && arms(gates[1]) === "patched/original" && !has(v, "decision"), gates[1]);
  check("a gate read into a variable folds the same way", gates[2]?.name === "fast-path" && arms(gates[2]) === "patched/original", gates[2]);
}

// ─── Helpers across files ────────────────────────────────────────────────────────

section("helpers: inlined when they hold steps, invisible when they do not");
{
  const helper = one(`await stamp(input); await noisy(); const s = describe(input);`,
    `async function stamp(o: any) { if (o.done) return; await charge(o); }\nasync function noisy() { log.info("x"); }\nconst describe = (o: any) => String(o);`);
  check("a helper's early return is a decision: the step after it is conditional", steps(helper).filter((n) => n.kind !== "decision").length === 1 && steps(helper).some((n) => n.name === "charge") && has(helper, "decision") && helper.nodes.filter((n) => n.kind === "end").length === 1, helper.nodes.map((n) => n.label));

  const twice = one(`// Reserve stock\n  await move(input, -1);\n  await charge(1);\n  await move(input, 1);`, `async function move(order: any, by: number) { await audit(order); await ship(by); }`);
  const groups = region(twice, "group");
  check("each call of a helper with several steps is its own group", groups.length === 2 && new Set(groups.map((g) => g.id)).size === 2, groups);
  check("a group takes the comment at the call, else the function's name", groups.map((g) => g.label).join("|") === "Reserve stock|Move", groups.map((g) => g.label));
  check("every step says where it is called, through the helper", steps(twice).every((n) => (n.sites ?? []).length > 0) && steps(twice).find((n) => n.name === "audit")!.sites![0]!.via.length === 1, steps(twice).map((n) => n.sites));

  const files = {
    "billing/charge.ts": `import { proxyActivities } from "@temporalio/workflow";\nconst { capture, receipt } = proxyActivities<any>({ startToCloseTimeout: "1m" });\nexport async function takePayment(id: string) { await capture(id); await receipt(id); }\nexport function format(id: string) { return id.trim(); }\nexport default async function settleUp(id: string) { await receipt(id); }`,
    "billing/index.ts": `export { takePayment as pay, format } from "./charge";\nexport { default as settleUp } from "./charge";\nexport * from "./more";`,
    "billing/more.ts": `import { sleep } from "@temporalio/workflow";\nexport const coolOff = async () => { await sleep("1 day"); };`,
  };
  const cross = one(`const id = format(input.id); await pay(id); await coolOff(); await settleUp(id); await b.pay(id);`, `import { pay, format, coolOff, settleUp } from "./billing";\nimport * as b from "./billing/index.js";`, files);
  check("a helper in another file is followed through a re-export and a rename", region(cross, "group")[0]?.label === "Take payment" && steps(cross).slice(0, 2).map((n) => n.name).join() === "capture,receipt", cross.nodes.map((n) => n.label));
  check("`export *` and a default export are followed", steps(cross)[2]?.kind === "timer" && steps(cross)[3]?.name === "receipt", labels(cross));
  check("a namespace import of a project file is followed, .js specifier and all", steps(cross).filter((n) => n.name === "capture").length === 2, labels(cross));
  check("a step in another file says which file", steps(cross)[0]?.loc.file === "billing/charge.ts" && steps(cross)[0]?.sites?.[0]?.via[0]?.file === "workflow.ts", steps(cross)[0]);
  check("a step-free helper from another file is invisible", !labels(cross).some((l) => /format/i.test(l)), labels(cross));

  const rec = one(`await again(3);`, `async function again(n: number): Promise<void> { await charge(n); if (n > 0) await again(n - 1); }`);
  check("recursion is drawn once: the steps, then a marker", steps(rec).filter((n) => n.name === "charge").length === 1 && steps(rec).some((n) => n.kind === "marker" && n.subtype === "repeat" && n.label === "Repeats again"), rec.nodes.map((n) => n.label));
  const pure = one(`const f = fib(10); await charge(f);`, `function fib(n: number): number { return n < 2 ? n : fib(n - 1) + fib(n - 2); }`);
  check("a recursive helper with no steps stays invisible", steps(pure).length === 1, labels(pure));

  const deep = analyseSource(`${PRELUDE}\nasync function a() { await b(); }\nasync function b() { await c(); }\nasync function c() { await charge(1); }\nexport async function main() { await a(); }`, { config: { maxDepth: 2 } }).workflows[0]!;
  check("past the depth limit a helper with steps is unknown, not dropped", deep.nodes.some((n) => n.kind === "unknown" && n.unknown?.code === "depth-limit"), deep.nodes);
  const deeper = analyseSource(`${PRELUDE}\nasync function a() { await b(); }\nasync function b() { await c(); }\nasync function c() { await d(); }\nasync function d() { await charge(1); }\nexport async function main() { await a(); }`, { config: { maxDepth: 2 } }).workflows[0]!;
  check("past the depth limit a helper that only calls helpers with steps is unknown too", deeper.nodes.some((n) => n.unknown?.code === "depth-limit"), deeper.nodes.map((n) => n.label));
  const chain = (n: number, calls: number) => `${PRELUDE}\n${Array.from({ length: n }, (_, i) => `async function h${i}() { ${i === n - 1 ? "await charge(1);" : `await h${i + 1}(); `.repeat(calls)} }`).join("\n")}\nexport async function main() { await h0(); }`;
  const twelve = analyseSource(chain(12, 1)).workflows[0]!;
  check("twelve helpers deep is followed by default", steps(twelve).some((n) => n.name === "charge") && !twelve.nodes.some((n) => n.kind === "unknown"), twelve.nodes.map((n) => n.label));
  const fan = analyseSource(chain(14, 2)).workflows[0]!;
  check("helpers that fan out stop at the helper-call budget and say so", fan.nodes.some((n) => n.unknown?.code === "depth-limit" && n.unknown.message.includes("helper calls are followed in one workflow")) && fan.nodes.length < 20000, fan.nodes.length);
}

section("unknown: drawn with a reason, never guessed");
{
  const dyn = one(`await acts[input.name](1);`);
  check("an activity chosen at run time", steps(dyn)[0]?.kind === "unknown" && steps(dyn)[0]?.unknown?.code === "computed-name", steps(dyn)[0]);
  const lit = one(`await acts["charge"](1);`);
  check("a literal member is not dynamic", steps(lit)[0]?.kind === "activity" && steps(lit)[0]?.name === "charge", steps(lit)[0]);
  const missing = one(`await auditTrail(1); const n = shout("x");`, `import { auditTrail, shout } from "./gone";`);
  check("a call into an import that cannot be read", steps(missing).filter((n) => n.kind === "unknown").length === 2 && steps(missing)[0]?.unknown?.code === "unresolved-import", steps(missing));
  const pkgCall = one(`const id = nanoid(); await charge(id);`, `import { nanoid } from "nanoid";`);
  check("a call into a package is not a step and not unknown", steps(pkgCall).length === 1, labels(pkgCall));
  const res = checkIR(ir(`await acts[input.name](1); await charge(1);`));
  check("check() fails a workflow with an unknown node", res.ok === false && res.workflows[0]!.unknown.length === 1 && res.workflows[0]!.unlabeled.length === 1, res);
  check("check() passes a clean one, and can require labels", checkIR(ir(`await charge(1);`)).ok === true && checkIR(ir(`await charge(1);`), { maxUnlabeled: 0 }).ok === false && checkIR(ir(`// Take payment\n await charge(1);`), { maxUnlabeled: 0 }).ok === true);
}

section("workflows: one graph per exported function");
{
  const multi = analyseSource(`${PRELUDE}
/** Ship one order. Then tell the customer. */
export async function shipOrder(id: string) { await ship(id); await tell(id); }
export const refundOrder = async (id: string) => { await refund(id); };
export async function tell(id: string) { await notify(id); }
export async function pureHelper(id: string) { return id.trim(); }
export function notAsync() { return 1; }
async function internal() { await charge(1); }`);
  check("exported functions with steps are the workflows, one another workflow also calls included", multi.workflows.map((w) => w.name).join() === "shipOrder,refundOrder,tell", multi.workflows.map((w) => w.name));
  const helperFile = analyseSource(`${PRELUDE}\nimport { tell } from "./helpers";\nexport async function shipOrder(id: string) { await ship(id); await tell(id); }`, { files: { "helpers.ts": `${PRELUDE}\nexport async function tell(id: string) { await notify(id); }` } });
  check("an exported helper in a file with no workflow of its own is not a workflow", helperFile.workflows.map((w) => w.name).join() === "shipOrder", helperFile.workflows.map((w) => w.name));
  check("the title is the first sentence of the comment above", multi.workflows[0]?.title === "Ship one order", multi.workflows[0]?.title);
  const named = analyseSource(`${PRELUDE}\nexport async function a() { await charge(1); }\nexport async function tell(id: string) { await notify(id); }\nexport async function b() { await tell("x"); }`, { workflows: ["tell", "a"] });
  check("an explicit list picks and orders them", named.workflows.map((w) => w.name).join() === "tell,a", named.workflows.map((w) => w.name));
  check("a name that is not there is a diagnostic", analyseSource(`export async function a() {}`, { workflows: ["zz"] }).diagnostics.some((d) => /zz/.test(d.message)));
  check("the IR says its version", multi.irVersion === IR_VERSION && /^1\./.test(IR_VERSION));
}

// ─── Adapters ────────────────────────────────────────────────────────────────────

section("adapters: a wrapper SDK read through config");
{
  const acmeConfig = await loadConfig(join(here, "fixtures/temporal/acme.config.json"));
  const acme = analyseFiles({ paths: [join(here, "fixtures/temporal/acme-order.ts")], config: acmeConfig, root: join(here, "fixtures/temporal") }).workflows[0]!;
  check("a JSON rule maps actions.* to activities, labelled by an argument", labels(acme)[0] === "Reserve the stock" && steps(acme)[0]?.labelSource === "adapter" && steps(acme)[0]?.name === "reserve", steps(acme)[0]);
  check("with a fallback to the member name", labels(acme).includes("Ship"), labels(acme));
  const appr = acme.nodes.find((n) => n.subtype === "approval");
  check("a callee rule maps humanApproval to a wait with its own arms", appr?.kind === "wait" && appr?.label === "Large order" && arms(appr) === "approved/rejected", appr);
  const bare = analyseFiles({ paths: [join(here, "fixtures/temporal/acme-order.ts")], root: join(here, "fixtures/temporal") }).workflows[0]!;
  check("without the config a wrapper call is unknown, and says to write an adapter rule", kinds(bare).filter((k) => k !== "decision").join() === "unknown,unknown,unknown,timer,unknown" && !!steps(bare)[0]?.unknown?.message.includes("docs/adapters.md"), kinds(bare));
  check("patterns: * is one segment, ** any number, | alternatives", matchPath("actions.*", ["actions", "x"]) && !matchPath("actions.*", ["actions", "x", "y"]) && matchPath("objects.*.**.take|count", ["objects", "order", "where", "where", "count"]) && !matchPath("objects.*.**.take", ["objects", "order", "where"]));

  const fnRule: StepsConfig = { rules: [{ match: (c) => c.member === "enqueue", kind: "signal", build: (c) => ({ label: `Enqueue ${c.h.template(c.args[0]) ?? "job"}`, name: "enqueue" }) }, { match: { callee: "metrics.*" }, ignore: true }] };
  const custom = ir(`await queue.enqueue(\`mail-\${input.id}\`); metrics.count(await charge(1));`, `declare const queue: any; declare const metrics: any;`, {}, fnRule).workflows[0]!;
  check("a function rule builds its own label; an ignore rule hides a call and what is inside it", labels(custom).join() === "Enqueue mail-{id}", labels(custom));
}

section("the Rhetra adapter (examples/rhetra.config.ts)");
{
  const e = rh(`
  expectOk(await actions.orderModify(run.entity, { status: "packing" }), "Stamp the order");
  // Tell the warehouse
  await actions.sendNotification(null, { topic: "ops", title: \`Order \${run.entity.uuid} ready\` });
  await actions.reorderRequestCreate(null, {});
  const lines = await objects.orderLine.where({ "order-id": "1" }).take(500);
  await sleep("2 days");
  log.info("noise"); const total = lines.length * 2;`,
  `const expectOk = (r: any, step: string) => { if (!r.ok) throw new Error(step); return r; };`);
  check("a wrapper's label argument wins", labels(e)[0] === "Stamp the order", labels(e));
  check("comment, verb + noun, read, timer", labels(e).slice(1).join("|") === "Tell the warehouse|Create reorder request|Find order lines|Wait 2 days", labels(e));
  check("details come from the arguments", steps(e)[0]!.detail === "status = packing" && steps(e)[1]!.detail === "Order {uuid} ready", steps(e).map((n) => n.detail));
  const a = rh(`await actions.reorderRequestCreate(null, {}); const ok = await human.approve("Procurement approval"); if (!ok) return; await actions.productModify(run.entity, {});`);
  const ap = a.nodes.find((n) => n.subtype === "approval");
  check("an approval folds its branch: approved / rejected, rejected ends", arms(ap) === "approved/rejected" && !has(a, "decision") && a.edges.some((x) => x.from === ap?.id && x.arm === "rejected" && a.nodes.find((n) => n.id === x.to)?.kind === "end"), a.nodes.map((n) => n.label));
  const fe = rh(`await forEach(objects.stock.where({ sp500: true }), (s) => actions.scanSpikeFade(s), { concurrency: 6, maxObjects: 20 });`);
  check("forEach is a loop region around its one action, with its set and budget", region(fe, "loop")[0]?.label === "For each stock" && region(fe, "loop")[0]?.detail === "where sp500 = true · 6 at a time · max 20" && steps(fe).length === 1, fe.regions);
  const ok = rh(`const r = await actions.orderFill(run.entity); if (!r.ok) { await actions.sendNotification(null, { topic: "ops", title: "failed" }); }`);
  check("a test of r.ok folds into the action: ok / failed", arms(steps(ok)[0]) === "ok/failed", steps(ok)[0]);
  const unk = rh(`await actions[name](run.entity);`, `const name = "x" as string;`);
  check("actions[name] is unknown, derived from the rule's pattern", steps(unk)[0]?.kind === "unknown" && steps(unk)[0]?.label === "Action chosen at run time", steps(unk)[0]);
  const lazy = rh(`const q = objects.order.where({ open: true }); const n = await q.count(); const tool = functions.lookup.asTool();`, `import { functions } from "@rhetra/workflow";`);
  check("a lazy query is not a step until it is taken or counted; asTool is not a call", labels(lazy).join() === "Count orders", labels(lazy));
}

// ─── Stable ids ──────────────────────────────────────────────────────────────────

section("ids are structural: unrelated edits move none");
{
  const base = `const lines = input.lines;
  await charge(input.id);
  if (lines.length > 3) { await notify("big"); }
  for (const line of lines) { await ship(line); if (line.fragile) { await audit(line); } }
  const ok = await condition(() => input.go, "1 day");
  if (!ok) { await refund(input.id); return; }
  await ship(input.id);`;
  const a = one(base);
  const logged = one(base.replace("await charge(input.id);", `log.info("added");\n  const y = 2;\n\n  // a remark that is far too long to be mistaken for a label, so nothing is renamed by it\n\n  await charge(input.id);`));
  check("adding a log line, a constant and a comment moves no id", JSON.stringify(ids(a)) === JSON.stringify(ids(logged)), [ids(a), ids(logged)]);

  const renamed = one(base.replace(/\blines\b/g, "rows").replace(/\bline\b/g, "row").replace(/\bok\b/g, "inTime"));
  check("renaming variables moves no id", JSON.stringify(ids(a)) === JSON.stringify(ids(renamed)), [ids(a), ids(renamed)]);
  check("though it does change labels, which is why ids are not made of labels", a.regions.find((r) => r.kind === "loop")!.label !== renamed.regions.find((r) => r.kind === "loop")!.label);

  const aliased = one(base.replace(/\bcharge\(/g, "takePayment("), `const { charge: takePayment } = acts;`);
  check("renaming an activity's local alias moves no id", JSON.stringify(ids(a)) === JSON.stringify(ids(aliased)), [ids(a), ids(aliased)]);

  const inserted = one(base.replace("for (const line of lines)", "await acts.packOrder(input.id);\n  for (const line of lines)"));
  const before = new Set(ids(a));
  const after = ids(inserted);
  check("inserting a new step adds one id and changes no other", after.filter((i) => !before.has(i)).join() === "main/activity:packOrder#1" && [...before].every((i) => after.includes(i)), after.filter((i) => !before.has(i)));

  const inBranch = one(base.replace(`await notify("big");`, `await notify("big"); await acts.flag(input.id);`));
  check("inserting a step inside one branch leaves every other id alone", ids(inBranch).filter((i) => !before.has(i)).length === 1 && [...before].every((i) => ids(inBranch).includes(i)));

  const dup = one(base.replace("await charge(input.id);", "await ship(0);\n  await charge(input.id);"));
  const moved = [...before].filter((i) => !ids(dup).includes(i));
  check("inserting an earlier call of the SAME activity shifts only that activity's counter", moved.length === 0 && ids(dup).filter((i) => !before.has(i)).join() === "main/activity:ship#3", [moved, ids(dup).filter((i) => !before.has(i))]);

  check("ids are readable: workflow / kind:name#n for steps, a path for structure", ids(a).includes("main/activity:charge#1") && ids(a).includes("main/decision#1") && ids(a).includes("main/loop#1/decision#1") && ids(a).includes("main/wait#1:timeout/end#1"), ids(a));
}

// ─── The fixtures: golden IR and Mermaid ─────────────────────────────────────────

section("fixtures: plain Temporal TypeScript, golden IR and Mermaid");
const fixtureDir = join(here, "fixtures/temporal");
const fixtureIR = analyseFiles({ paths: [fixtureDir], root: fixtureDir });
const schema = JSON.parse(readFileSync(join(pkg, "schema/ir.schema.json"), "utf8"));
{
  const names = fixtureIR.workflows.map((w) => w.name);
  const want = ["acmeOrder", "expenseApproval", "cart", "quarterlyReport", "regionReport", "moneyTransfer", "exportDataset", "subscription", "fulfilOrder"];
  check(`a directory finds the workflows and nothing else (${names.length})`, JSON.stringify(names) === JSON.stringify(want), names);
  check("the activities file and the shared helpers are not workflows", !names.some((n) => ["withdraw", "settle", "describe", "sendReceipt"].includes(n)), names);
  check("no warnings", fixtureIR.diagnostics.filter((d) => d.severity === "warning").length === 0, fixtureIR.diagnostics);

  const errors = validate(schema, JSON.parse(toJSON(fixtureIR)));
  check("the IR validates against schema/ir.schema.json", errors.length === 0, errors);
  check("the schema refuses a broken IR", validate(schema, { ...fixtureIR, workflows: [{ ...fixtureIR.workflows[0], nodes: [{ id: "x", kind: "banana" }] }] }).length > 0);

  // Internal consistency: what a viewer relies on without checking.
  const problems: string[] = [];
  for (const w of fixtureIR.workflows) {
    const nodeIds = new Set(w.nodes.map((n) => n.id));
    const regionIds = new Set(w.regions.map((r) => r.id));
    if (nodeIds.size !== w.nodes.length) problems.push(`${w.name}: duplicate node ids`);
    if (regionIds.size !== w.regions.length) problems.push(`${w.name}: duplicate region ids`);
    for (const n of w.nodes) if (n.region && !regionIds.has(n.region)) problems.push(`${w.name}: ${n.id} is in a region that does not exist`);
    for (const r of w.regions) if (r.parent && !regionIds.has(r.parent)) problems.push(`${w.name}: region ${r.id} has no parent ${r.parent}`);
    for (const e of w.edges) if (!nodeIds.has(e.from) || !nodeIds.has(e.to)) problems.push(`${w.name}: edge ${e.id} points nowhere`);
    const placed = new Map<string, number>();
    const visit = (list: string[]) => { for (const id of list) { placed.set(id, (placed.get(id) ?? 0) + 1); const n = w.nodes.find((x) => x.id === id); for (const a of n?.arms ?? []) if (a.region) visit(w.regions.find((r) => r.id === a.region)!.children); const r = w.regions.find((x) => x.id === id); if (r) visit(r.children); } };
    visit(w.body);
    for (const h of w.handlers) if (h.region) visit(w.regions.find((r) => r.id === h.region)!.children);
    for (const n of w.nodes) if (placed.get(n.id) !== 1) problems.push(`${w.name}: ${n.id} is listed ${placed.get(n.id) ?? 0} times in the body tree`);
  }
  check("every node is in the body tree exactly once; every reference resolves", problems.length === 0, problems);

  const goldenDir = join(here, "golden/temporal");
  mkdirSync(goldenDir, { recursive: true });
  let stale = 0;
  for (const w of fixtureIR.workflows) {
    const json = toJSON({ ...fixtureIR, workflows: [w], diagnostics: [] });
    const mmd = toMermaid(w);
    for (const [file, text] of [[`${w.name}.json`, json], [`${w.name}.mmd`, mmd]] as const) {
      const p = join(goldenDir, file);
      if (update) { writeFileSync(p, text); continue; }
      const same = existsSync(p) && readFileSync(p, "utf8") === text;
      if (!same) { stale++; check(`golden ${file}`, false, existsSync(p) ? firstDiff(readFileSync(p, "utf8"), text) : "missing: run with --update"); }
    }
    const lint = lintMermaid(mmd);
    if (lint.length > 0) check(`mermaid for ${w.name} is well formed`, false, lint);
  }
  if (update) note(`golden snapshots rewritten in ${goldenDir}`);
  else check(`golden IR and Mermaid match for all ${fixtureIR.workflows.length} workflows`, stale === 0);
  const extra = readdirSync(goldenDir).filter((f) => !fixtureIR.workflows.some((w) => f === `${w.name}.json` || f === `${w.name}.mmd`));
  check("no golden file is left over from a workflow that is gone", extra.length === 0, extra);
  check("every Mermaid diagram passes the structural lint", fixtureIR.workflows.every((w) => lintMermaid(toMermaid(w)).length === 0 && lintMermaid(toMermaid(w, { direction: "LR", details: true })).length === 0));
  check("several workflows fit in one diagram, one subgraph each", lintMermaid(toMermaid(fixtureIR)).length === 0 && (toMermaid(fixtureIR).match(/^  subgraph w\d+_wf\[/gm) ?? []).length === fixtureIR.workflows.length, lintMermaid(toMermaid(fixtureIR)));
  const tricky = toMermaid(ir(`// @step Say "hi" <b>now</b> | 50% & more #1 \`x\`\n await charge(1); if (input.a < 3 && input.b !== "x|y") { await ship(1); }`));
  check("quotes, pipes, angle brackets, ampersands and backticks in labels are escaped", lintMermaid(tricky).length === 0 && /#quot;hi#quot;/.test(tricky) && !/<b>/.test(tricky), [tricky, lintMermaid(tricky)]);

  // What the fixtures are there to show.
  const by = new Map(fixtureIR.workflows.map((w) => [w.name, w]));
  const mt = by.get("moneyTransfer")!;
  check("money transfer: the saga is a try region with an on-error compensation", region(mt, "try").length === 1 && region(mt, "compensation")[0]?.subtype === "on-error" && labels(mt).includes("Put the money back"), mt.regions);
  check("money transfer: the helper in shared/ is inlined as a group, through index.ts", region(mt, "group")[0]?.label === "Settle" && mt.nodes.some((n) => n.loc.file === "shared/receipts.ts"), mt.regions);
  check("money transfer: a constant imported through `export *` is read", mt.nodes.find((n) => n.kind === "wait")?.durationMs === 7_200_000 && mt.nodes.find((n) => n.kind === "decision")?.label === "Amount over 10000 or risk is high?", mt.nodes.find((n) => n.kind === "wait"));
  const sub = by.get("subscription")!;
  check("subscription: five handlers, the update with its own region", sub.handlers.length === 5 && sub.handlers.find((h) => h.name === "changePlan")?.region !== undefined, sub.handlers);
  check("subscription: the billing period is a race of a timer and a wait", region(sub, "race").length === 1 && sub.nodes.some((n) => n.summary === "Billing period"), sub.regions);
  const cart = by.get("cart")!;
  check("cart: continue-as-new loops back to the start", cart.edges.some((e) => e.kind === "loop-back"), cart.edges.map((e) => e.id));
  const exp = by.get("exportDataset")!;
  check("polling: the dynamic hook and the unreadable import are the only unknowns", exp.nodes.filter((n) => n.kind === "unknown").length === 2, exp.nodes.filter((n) => n.kind === "unknown"));
  check("polling: a local activity, and a timer whose duration is computed", exp.nodes.some((n) => n.subtype === "local") && exp.nodes.some((n) => n.kind === "timer" && n.durationMs === undefined));
  const fan = by.get("quarterlyReport")!;
  check("fan-out: a parallel loop over children, a fork, a timeout scope and an on-cancel compensation", region(fan, "parallel").length === 2 && region(fan, "scope")[0]?.subtype === "with-timeout" && region(fan, "compensation")[0]?.subtype === "on-cancel", fan.regions.map((r) => `${r.kind}/${r.subtype}`));
  const ver = by.get("fulfilOrder")!;
  check("versioned: two gates with arms and one deprecation marker", ver.nodes.filter((n) => n.kind === "marker").map((n) => n.subtype).join() === "deprecate-patch,patch,patch", ver.nodes.filter((n) => n.kind === "marker"));
  const boxes = fixtureIR.workflows.map((w) => `${w.name} ${steps(w).length}`);
  const readme = readFileSync(join(pkg, "README.md"), "utf8");
  check("the README has no em dashes", !readme.includes("\u2014"));
  check("no workflow reads like a compiler dump: every one stays under 25 nodes", fixtureIR.workflows.every((w) => steps(w).length < 25), boxes);
  const codey = fixtureIR.workflows.flatMap((w) => w.nodes).filter((n) => /[();=]|=>|\bawait\b|\bconst\b|\.\w+\(/.test(n.label));
  check("no label is a statement", codey.length === 0, codey.map((n) => n.label));
}

function firstDiff(a: string, b: string): string {
  const x = a.split("\n"); const y = b.split("\n");
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) return `line ${i + 1}\n  golden: ${x[i] ?? "(end)"}\n  now:    ${y[i] ?? "(end)"}\n(run with --update if the change is intended)`;
  return "";
}

// ─── Overlay ─────────────────────────────────────────────────────────────────────

section("overlay: a history mapped onto the graph, never guessed");
{
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
  const payload = (v: unknown) => ({ metadata: { encoding: b64("json/plain") }, data: b64(JSON.stringify(v)) });
  let seq = 0;
  let clock = Date.parse("2026-03-01T09:00:00Z");
  const reset = () => { seq = 0; clock = Date.parse("2026-03-01T09:00:00Z"); };
  /** One event in the shape `temporal workflow show --output json` prints. */
  const ev = (type: string, attrs: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): HistoryEvent => {
    clock += 1000;
    const key = `${type[0]!.toLowerCase()}${type.slice(1)}EventAttributes`;
    return { eventId: String(++seq), eventTime: new Date(clock).toISOString(), eventType: `EVENT_TYPE_${type.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase()}`, [key]: attrs, ...extra };
  };
  const activity = (name: string, outcome: "completed" | "failed" | "running" = "completed", summary?: string): HistoryEvent[] => {
    const s = ev("ActivityTaskScheduled", { activityId: String(seq), activityType: { name } }, summary ? { userMetadata: { summary: payload(summary) } } : {});
    const out = [s];
    if (outcome === "running") return out;
    out.push(ev("ActivityTaskStarted", { scheduledEventId: s.eventId }));
    out.push(outcome === "completed" ? ev("ActivityTaskCompleted", { scheduledEventId: s.eventId }) : ev("ActivityTaskFailed", { scheduledEventId: s.eventId, failure: { message: "Account closed", cause: { message: "AccountClosed" } } }));
    return out;
  };
  const mt = fixtureIR.workflows.find((w) => w.name === "moneyTransfer")!;
  const idOf = (w: Workflow, pred: (n: StepNode) => boolean) => w.nodes.find(pred)!.id;

  // The exact case: every activity type is called at one place, or in a fixed order on the main line.
  reset();
  const happy: HistoryEvent[] = [
    ev("WorkflowExecutionStarted", { workflowType: { name: "moneyTransfer" } }),
    ev("WorkflowTaskScheduled"), ev("WorkflowTaskStarted"), ev("WorkflowTaskCompleted"),
    ...activity("checkFraud"),
    ...activity("withdraw"),
    ...activity("deposit"),
    ...activity("recordLedgerEntry"),
    ...activity("sendReceipt"),
    ...activity("sendReceipt"),
    ev("WorkflowExecutionCompleted"),
  ];
  const o1 = overlay(fixtureIR, { events: happy });
  check("the workflow is picked by the history's workflow type", o1.workflow === "moneyTransfer" && o1.run.status === "completed" && !!o1.run.startedAt && !!o1.run.closedAt, o1.run);
  check("a unique activity type matches exactly", o1.nodes[idOf(mt, (n) => n.name === "withdraw")]?.status === "completed" && o1.nodes[idOf(mt, (n) => n.name === "withdraw")]?.match === "unique", o1.nodes);
  const receipts = mt.nodes.filter((n) => n.name === "sendReceipt");
  check("the same activity at two places on the straight line matches by order", receipts.length === 2 && receipts.every((n) => o1.nodes[n.id]?.hits === 1 && o1.nodes[n.id]?.match === "order"), receipts.map((n) => o1.nodes[n.id]));
  check("nothing is left over, workflow tasks are ignored", o1.unmatched.length === 0 && o1.ignored === 3, o1.unmatched);
  check("a node carries when it first and last ran", o1.nodes[receipts[0]!.id]!.firstAt! < o1.nodes[receipts[0]!.id]!.lastAt!, o1.nodes[receipts[0]!.id]);
  check("nodes the history never reached are simply absent", o1.nodes[idOf(mt, (n) => n.name === "refund")] === undefined && Object.keys(o1.nodes).length === 7, Object.keys(o1.nodes));

  // The ambiguous case: notifySupport is called in the review branch and in the compensation.
  reset();
  const review: HistoryEvent[] = [
    ev("WorkflowExecutionStarted", { workflowType: { name: "moneyTransfer" } }),
    ...activity("checkFraud"),
    ...activity("notifySupport"),
    ev("TimerStarted", { timerId: "1", startToFireTimeout: "7200s" }),
    ev("WorkflowExecutionSignaled", { signalName: "review" }),
    ev("TimerCanceled", { timerId: "1", startedEventId: "8" }),
    ...activity("withdraw"),
    ...activity("deposit", "failed"),
    ...activity("refund"),
    ...activity("notifySupport"),
    ev("WorkflowExecutionFailed", { failure: { message: "Account closed" } }),
  ];
  const o2 = overlay(mt, review);
  const support = mt.nodes.filter((n) => n.name === "notifySupport");
  const amb = o2.unmatched.filter((u) => u.name === "notifySupport");
  check("the same activity at two places that are not both on the straight line is left unmatched", amb.length === 2 && support.every((n) => o2.nodes[n.id] === undefined), o2.unmatched);
  check("with the reason and both candidates", /2 call sites .* no summary tells them apart/.test(amb[0]?.reason ?? "") && JSON.stringify(amb[0]?.candidates) === JSON.stringify(support.map((n) => n.id)), amb[0]);
  check("only the first event of an unmatched step is reported, not its outcome", amb.every((u) => u.eventType === "ActivityTaskScheduled"), amb);
  const waitId = idOf(mt, (n) => n.kind === "wait");
  check("a timer matches the one wait with that static duration", o2.nodes[waitId]?.match === "duration", o2.nodes[waitId]);
  check("a wait whose timer was cancelled got what it waited for", o2.nodes[waitId]?.status === "completed", o2.nodes[waitId]);
  check("a received signal is counted on its handler", o2.handlers[mt.handlers.find((h) => h.name === "review")!.id]?.hits === 1, o2.handlers);
  const dep = o2.nodes[idOf(mt, (n) => n.name === "deposit")];
  check("a failed activity says so, with the error", dep?.status === "failed" && dep?.lastError === "Account closed: AccountClosed", dep);
  check("the compensation that ran is marked", o2.nodes[idOf(mt, (n) => n.name === "refund")]?.status === "completed" && o2.run.status === "failed" && o2.run.failure === "Account closed", o2.run);

  reset();
  const timedOut = overlay(mt, [ev("WorkflowExecutionStarted", { workflowType: { name: "moneyTransfer" } }), ev("TimerStarted", { startToFireTimeout: "7200s" }), ev("TimerFired", { startedEventId: "2" })]);
  check("a wait whose timer fired timed out", timedOut.nodes[waitId]?.status === "timed-out", timedOut.nodes[waitId]);

  // Summaries make it exact: the subscription sets them on the charge and the period timer.
  const sub = fixtureIR.workflows.find((w) => w.name === "subscription")!;
  reset();
  const billed: HistoryEvent[] = [
    ev("WorkflowExecutionStarted", { workflowType: { name: "subscription" } }),
    ...activity("sendWelcomeEmail"),
    ev("TimerStarted", { startToFireTimeout: "1209600s" }),
    ev("TimerFired", { startedEventId: "5" }),
    ...activity("chargeCustomer", "completed", "Charge this period"),
    ev("TimerStarted", { startToFireTimeout: "2592000s" }, { userMetadata: { summary: payload("Billing period") } }),
    ev("TimerFired", { startedEventId: "10" }),
    ...activity("sendRenewalReminder"),
    ...activity("chargeCustomer", "failed", "Charge this period"),
    ...activity("sendPaymentFailedEmail"),
    ev("TimerStarted", { startToFireTimeout: "604800s" }),
    ev("WorkflowExecutionUpdateAccepted", { acceptedRequest: { input: { name: "changePlan" } } }),
    ...activity("updatePlan"),
    ev("WorkflowExecutionSignaled", { signalName: "cancel" }),
    ev("WorkflowExecutionSignaled", { signalName: "bogus" }),
    ...activity("auditLog"),
    ...activity("revokeAccess", "running"),
  ];
  const o3 = overlay(fixtureIR, billed);
  const chargeId = idOf(sub, (n) => n.name === "chargeCustomer");
  check("a summary on the event matches the node with that summary, even in a loop", o3.nodes[chargeId]?.match === "summary" && o3.nodes[chargeId]?.hits === 2 && o3.nodes[chargeId]?.status === "failed", o3.nodes[chargeId]);
  check("a timer's summary matches too", o3.nodes[idOf(sub, (n) => n.summary === "Billing period")]?.status === "completed" && o3.nodes[idOf(sub, (n) => n.summary === "Billing period")]?.match === "summary", o3.nodes);
  const timers = o3.unmatched.filter((u) => u.eventType === "TimerStarted");
  check("a timer that could be one of two waits, one with a computed duration, is not guessed", timers.length === 2 && timers.every((t) => (t.candidates ?? []).length === 2), timers);
  check("an update is counted on its handler, and its activity is matched inside the handler region", o3.handlers[sub.handlers.find((h) => h.name === "changePlan")!.id]?.hits === 1 && o3.nodes[idOf(sub, (n) => n.name === "updatePlan")]?.status === "completed", o3.handlers);
  check("a signal nobody handles is a leftover", o3.unmatched.some((u) => u.name === "bogus" && /no signal handler/.test(u.reason)), o3.unmatched);
  check("an activity the graph does not know is a leftover", o3.unmatched.some((u) => u.name === "auditLog" && /no node/.test(u.reason)), o3.unmatched);
  reset();
  const exp = fixtureIR.workflows.find((w) => w.name === "exportDataset")!;
  const hidden = overlay(exp, [ev("WorkflowExecutionStarted", { workflowType: { name: "exportDataset" } }), ...activity("archiveUrl")]);
  check("in a graph with unknown nodes, a leftover names the unknowns it may lie behind", /may lie behind an unknown node/.test(hidden.unmatched[0]?.reason ?? "") && hidden.unmatched[0]?.candidates?.length === 2, hidden.unmatched);
  const revoke = sub.nodes.filter((n) => n.name === "revokeAccess");
  check("an activity called at two places, one in a loop, stays unmatched while running", revoke.length === 2 && o3.unmatched.some((u) => u.name === "revokeAccess") && o3.run.status === "running", o3.unmatched);

  // The opt-in: a summary per call site, and the same events become exact.
  const tagged = ir(`for (const o of input.orders) {\n    if (o.express) await notify.executeWithOptions(withStepSummary("Tell the courier"), [o]);\n    await notify.executeWithOptions(withStepSummary("Tell the customer"), [o]);\n  }\n  await notify.executeWithOptions({ summary: main/done }, [1]);`).workflows[0]!;
  reset();
  const o4 = overlay(tagged, [ev("WorkflowExecutionStarted", { workflowType: { name: "main" } }), ...activity("notify", "completed", "Tell the customer"), ...activity("notify", "completed", "Tell the courier"), ...activity("notify", "completed", "Tell the customer"), ...activity("notify", "completed", "computed at run time")]);
  check("withStepSummary at each call site makes three call sites of one activity exact", o4.nodes[idOf(tagged, (n) => n.summary === "Tell the customer")]?.hits === 2 && o4.nodes[idOf(tagged, (n) => n.summary === "Tell the courier")]?.hits === 1, o4.nodes);
  check("a summary no node declares can only be the one site without a static summary", o4.unmatched.length === 0 && Object.values(o4.nodes).filter((n) => n.match === "unique").length === 1, [o4.unmatched, o4.nodes]);
  check("withStepSummary adds the summary and keeps the options", JSON.stringify(withStepSummary("A", { startToCloseTimeout: "1m" })) === JSON.stringify({ startToCloseTimeout: "1m", summary: "A" }) && withStepSummary("B").summary === "B");

  // The Web UI's download uses plain event type names; both shapes read the same.
  const plainNames = happy.map((e) => ({ ...e, eventType: String(e.eventType).replace("EVENT_TYPE_", "").toLowerCase().split("_").map((w) => w[0]!.toUpperCase() + w.slice(1)).join("") }));
  check("plain event type names (the Web UI export) read the same", JSON.stringify(overlay(fixtureIR, plainNames).nodes) === JSON.stringify(o1.nodes));

  const kids = ir(`await executeChild("invoice", {}); const h = await startChild("invoice", {}); await getExternalWorkflowHandle("x").signal("poke"); if (patched("v2")) await charge(1); if (input.again) await continueAsNew(input);`).workflows[0]!;
  reset();
  const o5 = overlay(kids, [
    ev("WorkflowExecutionStarted", { workflowType: { name: "main" } }),
    ev("StartChildWorkflowExecutionInitiated", { workflowType: { name: "invoice" } }), ev("ChildWorkflowExecutionStarted", { initiatedEventId: "2" }), ev("ChildWorkflowExecutionCompleted", { initiatedEventId: "2" }),
    ev("StartChildWorkflowExecutionInitiated", { workflowType: { name: "invoice" } }), ev("ChildWorkflowExecutionFailed", { initiatedEventId: "5", failure: { message: "boom" } }),
    ev("SignalExternalWorkflowExecutionInitiated", { signalName: "poke" }), ev("ExternalWorkflowExecutionSignaled", { initiatedEventId: "7" }),
    ev("MarkerRecorded", { markerName: "core_patch", details: { patch_id: { payloads: [payload("v2")] } } }),
    ev("WorkflowExecutionContinuedAsNew", {}),
  ]);
  const childNodes = kids.nodes.filter((n) => n.kind === "child");
  check("two children of one type on the main line match by order, each with its outcome", o5.nodes[childNodes[0]!.id]?.status === "completed" && o5.nodes[childNodes[1]!.id]?.status === "failed" && o5.nodes[childNodes[1]!.id]?.lastError === "boom", childNodes.map((n) => o5.nodes[n.id]));
  check("a signal sent, a version marker and continue-as-new are matched", o5.nodes[idOf(kids, (n) => n.kind === "signal")]?.status === "completed" && o5.nodes[idOf(kids, (n) => n.kind === "marker")]?.status === "completed" && o5.nodes[idOf(kids, (n) => n.kind === "continue-as-new")]?.status === "completed" && o5.run.status === "continued-as-new" && o5.unmatched.length === 0, o5);
  let threw = "";
  try { overlay(fixtureIR, [ev("WorkflowExecutionStarted", { workflowType: { name: "nope" } })]); } catch (e) { threw = String(e); }
  check("a history for a workflow the graph does not hold is an error, not a guess", /no workflow "nope"/.test(threw), threw);
}


// ─── Field cases: constructs found in real public code ──────────────────────────

/** Every node is reachable from the start, or sits in a handler or a compensation lane. Returns the ones that are not. */
function orphans(w: Workflow): string[] {
  const next = new Map<string, string[]>();
  for (const e of w.edges) next.set(e.from, [...(next.get(e.from) ?? []), e.to]);
  const seen = new Set<string>([w.nodes[0]!.id]);
  for (const q = [w.nodes[0]!.id]; q.length > 0;) for (const t of next.get(q.pop()!) ?? []) if (!seen.has(t)) { seen.add(t); q.push(t); }
  const regions = new Map(w.regions.map((r) => [r.id, r]));
  const aside = (id: string | undefined): boolean => {
    for (let r = id ? regions.get(id) : undefined; r; r = r.parent ? regions.get(r.parent) : r.of && r.kind === "arm" ? regions.get(w.nodes.find((n) => n.id === r!.of)?.region ?? "") ?? regions.get(r.of) : undefined) {
      if (r.kind === "handler" || r.kind === "compensation") return true;
    }
    return false;
  };
  return w.nodes.filter((n) => !seen.has(n.id) && !aside(n.region) && !/\/handler:[^/]+\/steps/.test(n.id) && !/\/compensation#\d+/.test(n.id)).map((n) => n.id);
}

section("field: what real code does");
{
  const dir = join(here, "fixtures/field");
  const fld = (...paths: string[]): StepsIR => analyseFiles({ paths: paths.map((p) => join(dir, p)), root: dir, cwd: dir });
  const wf = (i: StepsIR, name: string): Workflow => i.workflows.find((w) => w.name === name) ?? { name, loc: { file: "", line: 0, endLine: 0 }, body: [], nodes: [], regions: [], edges: [], handlers: [] };
  const names = (i: StepsIR) => i.workflows.map((w) => w.name).join();
  const mm = (i: StepsIR, name: string) => toMermaid(wf(i, name));
  const unknowns = (w: Workflow) => w.nodes.filter((n) => n.kind === "unknown");
  const edge = (w: Workflow, from: string, to: string) => w.edges.some((e) => w.nodes.find((n) => n.id === e.from)?.label === from && w.nodes.find((n) => n.id === e.to)?.label === to);

  // Callbacks and injected activities
  let i = fld("b-34-retry-wrapper-drops-wrapped-activity.ts");
  check("b-34 a callback passed to a retry helper is drawn where the helper calls it", labels(wf(i, "suggestionsWorkflow")).join() === "Suggest docs,Wait, time computed" || labels(wf(i, "suggestionsWorkflow")).includes("Suggest docs"), labels(wf(i, "suggestionsWorkflow")));
  i = fld("b-62-step-via-function-parameter.ts");
  check("b-62 an activity and a thunk handed to a helper are both followed", labels(wf(i, "runPlan")).join() === "Plan,Renew lease,Run step", labels(wf(i, "runPlan")));
  i = fld("b-30-activities-injected-into-helper.ts");
  check("b-30 a proxy and a callback injected into a helper", names(i) === "childWorkflow,parentWorkflow" && kinds(wf(i, "parentWorkflow")).join() === "activity,child,activity", [names(i), kinds(wf(i, "parentWorkflow"))]);
  i = fld("b-43-steps-in-callbacks-passed-to-helpers.ts");
  check("b-43 thunks run by a pool helper, and a signal sent from a callback", labels(wf(i, "fanOut")).join() === "Split,Run branch,Join" && region(wf(i, "fanOut"), "parallel").length === 1 && labels(wf(i, "parent")).includes("Signal cancel"), [labels(wf(i, "fanOut")), labels(wf(i, "parent"))]);
  i = fld("c-1-thunk-to-local-helper.ts");
  check("c-1 a thunk to a helper declared inside the workflow", labels(wf(i, "thunkWorkflow")).join() === "Prepare,Charge,Notify", labels(wf(i, "thunkWorkflow")));
  i = fld("c-15-step-in-thunk-to-imported-helper.ts");
  check("c-15 sleep and a check thunk passed in an options object", kinds(wf(i, "retryThunkWorkflow")).filter((k) => k !== "decision").join() === "activity,timer,activity", labels(wf(i, "retryThunkWorkflow")));
  i = fld("c-21-activities-injected-as-parameter.ts");
  check("c-21 activities passed as an object of functions", labels(wf(i, "agentWorkflow")).filter((l) => /llm|message|subagent/i.test(l)).length === 3, labels(wf(i, "agentWorkflow")));
  i = fld("c-4-thunk-pool.ts");
  check("c-4 a list of thunks run by a limiter", labels(wf(i, "poolWorkflow")).join() === "Start,Analyse,Finish", labels(wf(i, "poolWorkflow")));
  i = fld("b-66-non-async-workflow-function.ts");
  check("b-66 workflows that are not async, through a wrapper that takes the work", names(i).includes("acquireWorkflow") && names(i).includes("reconcileWorkflow") && labels(wf(i, "acquireWorkflow")).includes("Observe"), [names(i), labels(wf(i, "acquireWorkflow"))]);
  check("b-66 the wrapper on its own says its callback is not known", !wf(i, "recoverable").nodes.length || unknowns(wf(i, "recoverable")).length === 1, names(i));
  i = fld("b-68-catch-steps-drawn-on-main-line.ts");
  check("b-68 a function received by the workflow itself is unknown, and the catch is an error arm", unknowns(wf(i, "wf"))[0]?.unknown?.code === "opaque-call" && arms(wf(i, "wf").nodes.find((n) => n.kind === "unknown")) === "ok/on error", wf(i, "wf").nodes);

  // Proxies and factories
  i = fld("b-29-proxy-factory-activity-dropped.ts");
  check("b-29 a proxy built by a factory function", labels(wf(i, "gradeViaFactory")).join() === "Grade,Finish", labels(wf(i, "gradeViaFactory")));
  i = fld("c-3-proxy-factory.ts");
  check("c-3 proxies from factories, one chosen by a ternary", labels(wf(i, "factoryWorkflow")).join() === "Init,Scan,Report", labels(wf(i, "factoryWorkflow")));
  i = fld("b-31-conditional-proxy-dropped.ts");
  check("b-31 one of two proxies chosen inline", labels(wf(i, "explainWorkflow")).join() === "Explain", names(i));
  i = fld("b-20-helper-returned-activity-dropped.ts");
  check("b-20 an activity picked by name inside a helper is unknown, not dropped", unknowns(wf(i, "runSteps"))[0]?.unknown?.code === "computed-name" && labels(wf(i, "runSteps")).includes("Finish"), labels(wf(i, "runSteps")));
  i = fld("b-21-computed-destructure-invented-name.ts");
  check("b-21 a computed destructure never invents an activity name", unknowns(wf(i, "runOne")).length === 1 && !wf(i, "runOne").nodes.some((n) => n.name === "act"), wf(i, "runOne").nodes);
  i = fld("b-32-object-method-workflow-dropped.ts");
  check("b-32 steps in an object literal of functions", labels(wf(i, "shardWorkflow")).join() === "Start shard,Finish shard", labels(wf(i, "shardWorkflow")));
  i = fld("c-22-wake-helper-object.ts");
  check("c-22 a handler name passed as a literal, and a wait behind an object method", wf(i, "wakeWorkflow").handlers[0]?.name === "wakeTask" && has(wf(i, "wakeWorkflow"), "wait"), wf(i, "wakeWorkflow").handlers);
  i = fld("b-3-aliased-executechild-inlines-child-body.ts");
  check("b-3 executeChild or startChild through a variable is a child, not its body", kinds(wf(i, "archive")).join() === "activity,child" && names(i) === "deleteFilesWorkflow,archive", [names(i), kinds(wf(i, "archive"))]);

  // Returns, breaks, switches
  i = fld("b-61-return-in-inlined-helper.ts");
  check("b-61 every way out of a helper reaches the next step", orphans(wf(i, "review")).length === 0 && has(wf(i, "review"), "end") && wf(i, "review").nodes.some((n) => n.label === "Active?"), mm(i, "review"));
  i = fld("b-35-return-in-scope-callback-ends-flow.ts");
  check("b-35 a return in a scope callback or a helper goes on after it", edge(wf(i, "scopeReturn"), "Discard", "Paused?") && edge(wf(i, "helperReturn"), "Discard", "Done"), mm(i, "scopeReturn"));
  i = fld("b-60-return-in-parallel-map-callback.ts");
  check("b-60 both returns of a parallel map callback reach the step after", edge(wf(i, "collectAll"), "Fetch fast", "Publish") && edge(wf(i, "collectAll"), "Fetch slow", "Publish"), mm(i, "collectAll"));
  i = fld("b-40-helper-switch-return-disconnects.ts");
  check("b-40 a helper that returns from every switch case stays connected", orphans(wf(i, "wf")).length === 0 && labels(wf(i, "wf")).includes("Finish") && edge(wf(i, "wf"), "Step a", "No outcome?"), mm(i, "wf"));
  i = fld("c-2-helper-early-return.ts");
  check("c-2 a step behind a helper's early return is conditional", has(wf(i, "earlyReturnWorkflow"), "decision") && edge(wf(i, "earlyReturnWorkflow"), "Audit", "Last"), mm(i, "earlyReturnWorkflow"));
  i = fld("c-8-helper-return-dead-end.ts");
  check("c-8 an arm that returns from a helper goes on to the next step", edge(wf(i, "deadEndWorkflow"), "Purge", "Summary") && edge(wf(i, "deadEndWorkflow"), "Tidy", "Summary"), mm(i, "deadEndWorkflow"));
  i = fld("samples-4-break-in-stepless-if-orphans-next-step.ts");
  check("samples-4 a break that is the loop's only exit leads to the step after", orphans(wf(i, "drainThenFinish")).length === 0 && edge(wf(i, "drainThenFinish"), "Exit loop", "Finish"), mm(i, "drainThenFinish"));
  i = fld("b-41-loop-break-exit-dropped.ts");
  check("b-41 breaks in nested ifs, in a try, and at the end of the body", ["syncLoop", "retryUntilDone", "plainBreak"].every((n) => orphans(wf(i, n)).length === 0) && edge(wf(i, "retryUntilDone"), "Exit loop", "After loop") && edge(wf(i, "plainBreak"), "Attempt", "After loop"), mm(i, "retryUntilDone"));
  i = fld("c-18-while-true-break-no-exit.ts");
  check("c-18 a polling loop leaves by its break", edge(wf(i, "pollWorkflow"), "Exit loop", "Use"), mm(i, "pollWorkflow"));
  i = fld("c-14-break-in-switch-case.ts");
  check("c-14 a break in a switch case leaves the switch, not the loop", !wf(i, "breakInSwitchWorkflow").nodes.some((n) => n.label === "Exit loop") && edge(wf(i, "breakInSwitchWorkflow"), "Sync", "Record") && edge(wf(i, "breakInSwitchWorkflow"), "Ok?", "Record"), mm(i, "breakInSwitchWorkflow"));
  i = fld("b-63-helper-awaited-in-if-condition.ts", "c-10-step-in-if-condition.ts");
  check("b-63 c-10 a helper awaited in an if condition runs before the decision", region(wf(i, "onLeave"), "parallel").length === 1 && labels(wf(i, "conditionStepWorkflow")).includes("Mark"), [mm(i, "onLeave"), labels(wf(i, "conditionStepWorkflow"))]);

  // Error paths
  i = fld("b-2-promise-catch-callback-steps-on-main-line.ts");
  check("b-2 a .catch callback is the step's error arm", arms(wf(i, "startWithCleanup").nodes.find((n) => n.name === "startThing")) === "ok/on error", mm(i, "startWithCleanup"));
  i = fld("b-33-catch-steps-on-main-line.ts");
  check("b-33 a try around a package call: the call is unknown, the catch its error arm", unknowns(wf(i, "batchWorkflow")).length === 1 && arms(unknowns(wf(i, "batchWorkflow"))[0]) === "ok/on error", mm(i, "batchWorkflow"));
  check("a try with nothing visible in it still keeps its catch off the main line", arms(one(`try { input.check(); } catch (e) { await refund(1); } await ship(1);`).nodes.find((n) => n.subtype === "try")) === "no/on error");
  i = fld("c-9-swallowing-catch.ts");
  check("c-9 a catch that carries on flows to what follows the try", edge(wf(i, "swallowWorkflow"), "Record error", "After"), mm(i, "swallowWorkflow"));
  i = fld("samples-9-finally-drawn-as-next-step.ts", "c-11-finally.ts");
  check("samples-9 c-11 a finally block is framed as running on failure too", wf(i, "workThenCleanup").regions.some((r) => r.kind === "group" && r.subtype === "finally") && wf(i, "finallyWorkflow").regions.some((r) => r.subtype === "finally"), wf(i, "workThenCleanup").regions);
  i = fld("b-6-unawaited-scope-run-drawn-sequential.ts");
  { const w = wf(i, "workWithWatchdog"); const bg = w.regions.find((r) => r.subtype === "background");
    check("b-6 a scope started without await is a background frame beside the body", !!bg && edge(w, "Start", "Wait 1 hour") && edge(w, "Start", "Do work") && !edge(w, "Close out", "Do work"), mm(i, "workWithWatchdog")); }
  i = fld("b-26-unawaited-loop-start-drawn-sequential.ts");
  check("b-26 a loop that only starts steps is a parallel region", wf(i, "startAllThenWait").regions.some((r) => r.kind === "parallel" && r.label === "For each item, in parallel") && edge(wf(i, "startAllThenWait"), "Do item", "Finish"), mm(i, "startAllThenWait"));
  i = fld("r2-b-42-unawaited-pool.ts");
  check("b-42 a hand-written pool is a parallel region, not a background frame", wf(i, "fanOutWorkflow").regions.some((r) => r.kind === "parallel") && !wf(i, "fanOutWorkflow").regions.some((r) => r.subtype === "background"), mm(i, "fanOutWorkflow"));
  { const w = one(`void charge(1); await ship(2);`); const j = one(`const p = charge(1); await p; await ship(2);`); const k = one(`const p = charge(1); await ship(2); await p;`);
    check("a step started with void is in the background; the next step does not wait for it", w.regions.some((r) => r.subtype === "background") && w.edges.some((e) => e.from.endsWith("/start") && w.nodes.find((n) => n.id === e.to)?.name === "ship"), toMermaid(w));
    check("a promise awaited straight away is a plain step", !j.regions.some((r) => r.subtype === "background"), toMermaid(j));
    check("an awaited step under a cast is a plain step", !one(`const r = (await charge(1)) as number; await ship(r);`).regions.some((r) => r.subtype === "background"), "");
    check("a promise awaited after other steps ran beside them", k.regions.some((r) => r.subtype === "background"), toMermaid(k)); }
  i = fld("r2-samples-1-package-work-consumed.ts");
  { const unk = (n: string) => wf(i, n).nodes.filter((x) => x.unknown?.code === "opaque-call").map((x) => x.label).join(",");
    check("samples-1 for await over a package call is unknown, not dropped", unk("a") === "? Run async" || unk("a") === "Run async", unk("a"));
    check("samples-1 for await over a stream property of a package value is unknown", unk("b").includes("Text stream"), unk("b"));
    check("samples-1 a package promise held in a variable and awaited later is unknown", unk("c") !== "" && unk("i") !== "", [unk("c"), unk("i")]);
    check("samples-1 package calls in Promise.all are unknown, one per call", unk("d").split(",").length === 2, unk("d"));
    check("samples-1 package calls returned from a joined map callback are unknown", unk("e") !== "" && unk("g") !== "", [unk("e"), unk("g")]);
    check("samples-1 .then on a package call adds no second unknown", unk("f").split(",").length === 1, unk("f")); }
  { const src = (decl: string) => `import { Agent } from "some-agent-sdk";\nimport { sleep } from "@temporalio/workflow";\nexport async function main(p: string) { ${decl} await sleep(1000); if (p) { agent = new Agent({}); } await agent!.invoke(p); }`;
    const lbl = (d: string) => analyseSource(src(d)).workflows[0]?.nodes.filter((n) => n.unknown).map((n) => n.label).join(",");
    check("samples-4 a let declared empty and assigned once stands for that value", lbl("let agent: Agent | undefined;") === "Invoke" && lbl("let agent: Agent | null = null;") === "Invoke", [lbl("let agent: Agent | undefined;"), lbl("let agent: Agent | null = null;")]); }
  { const w = one(`for (const x of input.items) { await charge(x); return; } await ship(1);`);
    const end = w.nodes.find((n) => n.kind === "end");
    check("samples-7 a loop body that always returns ends there; the step after the loop is reached only past the loop", !!end && w.edges.some((e) => e.to === end!.id && w.nodes.find((n) => n.id === e.from)?.name === "charge") && !w.edges.some((e) => w.nodes.find((n) => n.id === e.from)?.name === "charge" && w.nodes.find((n) => n.id === e.to)?.name === "ship") && w.edges.some((e) => e.from.endsWith("/start") && w.nodes.find((n) => n.id === e.to)?.name === "ship"), toMermaid(w));
    const h = one(`await once(input.items); await ship(1);`, `async function once(xs: string[]) { let n = 0; while (n < 3) { n++; try { await charge(n); await refund(n); return; } catch (e) { if (n === 3) throw e; } } }`);
    check("samples-7 a retry loop in a helper: its return leaves the helper and goes on", h.edges.some((e) => h.nodes.find((n) => n.id === e.from)?.name === "refund" && h.nodes.find((n) => n.id === e.to)?.name === "ship"), toMermaid(h));
    check("samples-7 no node is cut off by a loop that returns", orphans(w).length === 0 && orphans(h).length === 0, [orphans(w), orphans(h)]); }
  { const act = (mod: string) => analyseSource(`import { Thing } from "${mod}";\nexport async function chargeCard(id: string) { const t = new Thing(); await new Promise((r) => setTimeout(r, 1000)); return id; }`).workflows.length;
    check("samples-3 a /client, /worker or /activity subpath of a Temporal package is host code: no workflow, no timer from setTimeout", act("@temporalio/workflow-streams/client") === 0 && act("@temporalio/some-plugin/worker") === 0 && act("@temporalio/some-plugin/activities") === 0 && act("@temporalio/workflow-streams") === 1, [act("@temporalio/workflow-streams/client"), act("@temporalio/some-plugin/worker"), act("@temporalio/workflow-streams")]); }
  { const w = analyseSource(`import * as wf from "@temporalio/workflow";\ndeclare const service: any;\nconst nexus = wf.createNexusServiceClient({ service, endpoint: "ep" });\nexport async function main() { const [first, , third] = await Promise.all([nexus.startOperation("bill", {}), wf.sleep(1), nexus.startOperation("ship", {})]); await first.result(); await third.result(); }`).workflows[0]!;
    const waits = w.nodes.filter((n) => n.kind === "wait").map((n) => `${n.label}:${n.subtype}`).join(",");
    check("samples-2 a handle destructured from Promise.all keeps what it is a handle of", waits === "Wait for bill:nexus-result,Wait for ship:nexus-result", waits); }
  { const src = (reg: string) => `import { Agent } from "some-agent-sdk";\nimport { proxyActivities } from "@temporalio/workflow";\nconst { lookUp, save } = proxyActivities<any>({ startToCloseTimeout: "1m" });\nexport async function main(p: string) { const agent = new Agent({}); ${reg} await save(p); const out = await agent.run(p); return out; }`;
    for (const [how, reg] of [["a const", `const t = { name: "x", handler: async (q: string) => lookUp(q) }; const reg = agent.define({ name: "look", onCall: async (q: string) => lookUp(q) });`], ["a statement", `agent.addTool({ name: "look", onCall: async (q: string) => lookUp(q) });`]] as const) {
      const w = analyseSource(src(reg)).workflows[0]!;
      const id = (n: string) => w.nodes.find((x) => x.name === n)?.id;
      check(`samples-5 a callback handed over in ${how} is a side frame, not a step before the next one`, !!id("lookUp") && !w.edges.some((e) => e.from === id("lookUp") && e.to === id("save")) && w.edges.some((e) => e.from.endsWith("/start") && e.to === id("save")) && orphans(w).length === 0, toMermaid(w));
    } }
  { const w = one(`const undo: Array<() => Promise<void>> = []; try { await charge(1); undo.push(() => refund(1)); await ship(1); undo.push(() => notify(1)); await audit(1); } catch (e) {\n// something broke, roll it all back\nawait rollback(undo); throw e; }`, `async function rollback(list: Array<() => Promise<void>>) { if (list.length > 0) { for (const u of list.reverse()) await u(); } }`);
    const id = (n: string) => w.nodes.find((x) => x.name === n)?.id;
    check("samples-6 closures run from a list are drawn with no order between them, in a frame that says so", w.regions.some((r) => r.subtype === "registered") && !!id("refund") && !!id("notify") && !w.edges.some((e) => e.kind === "flow" && ((e.from === id("refund") && e.to === id("notify")) || (e.from === id("notify") && e.to === id("refund")))), toMermaid(w));
    check("samples-6 a comment on a call does not name a decision inside the helper", !w.nodes.some((n) => n.kind === "decision" && n.labelSource === "comment"), w.nodes.filter((n) => n.kind === "decision").map((n) => n.label)); }
  { const src = (body: string) => `import { memo } from "some-lib";\nimport { proxyActivities } from "@temporalio/workflow";\nconst { lookUp } = proxyActivities<any>({ startToCloseTimeout: "1m" });\nconst tidy = memo((t: string) => t.trim());\nconst fetchIt = memo(async (t: string) => lookUp(t), { name: "fetch" });\nexport async function main(p: string) { ${body} }`;
    const w = analyseSource(src(`const a = await tidy(p); await fetchIt(a);`)).workflows[0]!;
    check("samples-11 a package wrapper around a function written here is followed into that function", w.nodes.filter((n) => n.kind === "unknown").length === 0 && w.nodes.some((n) => n.name === "lookUp"), w.nodes.map((n) => n.label)); }
  { const w = one(`try { await charge(1); await ship(1); } catch (e) { if (isCancellation(e)) { await CancellationScope.nonCancellable(async () => { await refund(1); }); } throw e; }`);
    const sc = w.regions.find((r) => r.subtype === "non-cancellable");
    check("samples-8 a non-cancellable scope inside a cancel handler keeps its frame", !!sc && sc.children.some((c) => c.includes("refund")), w.regions.map((r) => [r.label, r.children])); }
  { const helpers = `function isClean(values: string[]): boolean { if (values.length > 100) return false; for (const v of values) { if (v.length === 0) return false; } return true; }
function pick(a: number, b: number) { switch (a) { case 1: return b; default: if (b > 2) { return a; } return 0; } }
async function guarded(n: number) { if (n < 0) return; if (n > 9) { n = 9; } await charge(n); if (n === 3) return; await refund(n); }`;
    const quiet = one(`const ok = isClean(input.items); const s = input.items.sort((x, y) => pick(x.length, y.length)); await charge(1); if (isClean(s)) { input.items.map((v) => (v.length > 2 ? v : "")); } await ship(1);`, helpers);
    check("c-1 code with no step draws nothing, through helpers, callbacks and loops", quiet.nodes.map((n) => n.label).join(",") === "Start,Charge,Ship,End" && quiet.regions.length === 0, toMermaid(quiet));
    const mixedH = one(`await guarded(input.n); await ship(1);`, helpers);
    const dec = mixedH.nodes.filter((n) => n.kind === "decision");
    check("c-1 in a helper with steps, an early return that skips a step stays a decision; a branch that changes no step goes", dec.length === 2 && orphans(mixedH).length === 0, toMermaid(mixedH)); }
  { const h = `async function retry(n: number) { for (let k = 0; k < n; k++) { try { return await charge(k); } catch (e) { if (k < n - 1) { await sleep(1000); } } } throw new Error("gave up"); }
async function route(t: string) { switch (t) { case "a": await ship(1); return 1; case "bad": throw new Error("bad"); default: return 0; } }`;
    const r = one(`await retry(3); await ship(1);`, h);
    check("b-1 a retry helper that gives up ends in Fail, it does not carry on", r.nodes.some((n) => n.kind === "end" && n.subtype === "fail") && orphans(r).length === 0, toMermaid(r));
    const sw = one(`const x = await route(input.t); if (input.ok) { await charge(1); } else { throw new Error("no"); } await refund(1);`, h);
    check("b-43 a switch case or an else arm that only throws is a Fail end", sw.nodes.filter((n) => n.subtype === "fail").length === 2, toMermaid(sw));
    const g = one(`const v = await charge(1); if (!v) throw new Error("none"); try { await ship(1); throw new Error("x"); } catch (e) { await refund(1); } await notify(1);`);
    check("a plain guard and a throw that a catch takes are still not drawn as Fail", !g.nodes.some((n) => n.subtype === "fail"), toMermaid(g));
    const after = one(`if (input.a) { await charge(1); throw new Error("stop"); } await ship(1);`);
    check("b-50 a throw after steps in an arm is a Fail end", after.edges.some((e) => after.nodes.find((n) => n.id === e.from)?.name === "charge" && after.nodes.find((n) => n.id === e.to)?.subtype === "fail"), toMermaid(after)); }
  { const h = `async function attempt(n: number) { try { await charge(n); await ship(n); } catch { await refund(n); return "failed"; } return "ok"; }`;
    const w = one(`const r = await attempt(1); await notify(1);`, h);
    const e = (a: string, b: string) => w.edges.some((x) => w.nodes.find((n) => n.id === x.from)?.name === a && w.nodes.find((n) => n.id === x.to)?.name === b);
    check("b-21 a return in a helper's catch leads on to what follows the helper", e("refund", "notify") && e("ship", "notify") && orphans(w).length === 0, toMermaid(w));
    const l = one(`for (const x of input.items) { try { await charge(x); await ship(x); } catch { await refund(x); break; } } await notify(1);`);
    check("c-17 a break in a catch leads to what follows the loop", l.edges.some((x) => l.nodes.find((n) => n.id === x.from)?.subtype === "break" && l.nodes.find((n) => n.id === x.to)?.name === "notify") && orphans(l).length === 0, toMermaid(l)); }
  { const h = `type A = { charge(n: number): Promise<void>; ship(n: number): Promise<void> };
async function viaMember(p: { acts: A }) { await p.acts.charge(1); }
async function viaLocal(p: { acts: A; n: number }) { const { acts, n } = p; await acts.ship(n); }
async function viaPattern({ acts }: { acts: A }) { await acts.charge(2); }
async function mid(acts: A) { await viaMember({ acts }); await viaLocal({ acts, n: 1 }); await viaPattern({ acts }); }
async function lost(ctx: { deps: { acts: A } }) { await ctx.deps.acts.charge(3); }`;
    const w = one(`await mid({ charge, ship }); await mid({ ...{ charge, ship } });`, h);
    check("c-6 activities handed on inside parameter objects are followed: member, destructured local, destructured parameter, spread", steps(w).map((n) => n.name).join(",") === "charge,ship,charge,charge,ship,charge", steps(w).map((n) => n.name));
    const u = one(`await lost(input as any);`, h);
    check("c-6 an awaited call on a member of a parameter that cannot be traced is unknown", u.nodes.some((n) => n.unknown?.code === "opaque-call"), u.nodes.map((n) => n.label)); }
  i = fld("b-65-continue-skips-finally.ts");
  check("b-65 a continue inside a try passes through its finally", edge(wf(i, "tickLoop"), "Skip", "Cleanup") && edge(wf(i, "tickLoop"), "Submit", "Cleanup"), mm(i, "tickLoop"));
  const finRet = one(`await watch(input); await ship(1);`, `async function watch(o: any) { try { while (true) { await charge(1); if (o.done) return; } } finally { await refund(1); } }`);
  check("a return inside a try in a helper passes through the finally, then goes on", edge(finRet, "Not done?", "Refund") && edge(finRet, "Refund", "Ship") && orphans(finRet).length === 0, toMermaid(finRet));
  const dead = one(`if (input.old) return legacy(); await ship(1);`, `async function legacy(): Promise<never> { while (true) { await charge(1); } }`);
  check("no End is drawn after a loop that never exits", orphans(dead).length === 0 && dead.nodes.filter((n) => n.kind === "end").length === 1 && !dead.edges.some((e) => e.kind === "flow" && dead.nodes.find((n) => n.id === e.from)?.name === "charge"), toMermaid(dead));
  const canTry = one(`try { await charge(1); await ship(1); return continueAsNew(); } catch (e) { await refund(1); throw e; }`);
  check("a try that ends in continue-as-new gets no second End", orphans(canTry).length === 0 && !canTry.nodes.some((n) => n.kind === "end" && n.label === "End"), toMermaid(canTry));
  i = fld("samples-3-saga-compensation-array-dropped.ts");
  check("samples-3 a saga: compensations pushed to a list are drawn where the list is run", region(wf(i, "openAccount"), "try").length === 1 && region(wf(i, "openAccount"), "compensation").length === 1 && labels(wf(i, "openAccount")).join() === "Create account,Add address,Add client,Clear postal addresses,Remove client" && unknowns(wf(i, "openAccount")).length === 0, mm(i, "openAccount"));
  const lost = one(`const undo: Array<() => Promise<void>> = []; await charge(1); undo.push(() => refund(1)); await ship(1);`);
  check("closures put in a list nobody is seen to run are an unknown, not silence", unknowns(lost).length === 1 && unknowns(lost)[0]!.unknown!.code === "opaque-call", lost.nodes);

  // Concurrency
  i = fld("samples-6-promise-variables-lose-concurrency.ts", "b-42-race-over-promise-variables.ts", "c-16-map-then-promise-all.ts", "b-1-map-into-wait-helper-drawn-sequential.ts");
  check("samples-6 promises in variables: raced, and gathered from a loop", region(wf(i, "raceVar"), "race").length === 1 && region(wf(i, "startedThenRaced"), "race").length === 1 && region(wf(i, "fanOut"), "parallel").length === 1 && region(wf(i, "fanOut"), "loop").length === 0, mm(i, "fanOut"));
  check("b-42 a timer and a wait held in variables, then raced", region(wf(i, "waitWithTimeout"), "race").length === 1, mm(i, "waitWithTimeout"));
  check("c-16 a map awaited later by Promise.all is drawn once, in parallel", region(wf(i, "mapThenAllWorkflow"), "parallel").length === 1 && region(wf(i, "mapThenAllWorkflow"), "loop").length === 0 && steps(wf(i, "mapThenAllWorkflow")).length === 2, mm(i, "mapThenAllWorkflow"));
  check("b-1 a mapped list handed to a helper that awaits it all", region(wf(i, "fanOut~2"), "parallel").length === 1 && region(wf(i, "fanOut~2"), "loop").length === 0, [names(i), mm(i, "fanOut~2")]);
  i = fld("b-50-short-circuit-steps-drawn-unconditional.ts");
  check("b-50 steps behind ?? and && are conditional", wf(i, "resumeOrOpen").nodes.filter((n) => n.kind === "decision").length === 2 && edge(wf(i, "resumeOrOpen"), "Send notice", "Scan"), mm(i, "resumeOrOpen"));
  i = fld("samples-2-negated-condition-arms-swapped.ts");
  const neg = wf(i, "negatedIntoVariable");
  check("samples-2 a negated wait result in a variable keeps its arms", neg.edges.some((e) => e.label === "timed out" && neg.nodes.find((n) => n.id === e.to)?.label === "Refund") && neg.edges.some((e) => e.label === "received" && neg.nodes.find((n) => n.id === e.to)?.label === "Ship"), mm(i, "negatedIntoVariable"));

  // Names and values that are not static
  i = fld("samples-7-reassigned-let-used-as-static-signal-name.ts", "c-17-reassigned-sleep-duration.ts", "b-5-computed-sleep-labelled-zero.ts");
  check("samples-7 a signal named by a reassigned variable is unknown", unknowns(wf(i, "release"))[0]?.unknown?.code === "computed-name" && !wf(i, "release").nodes.some((n) => n.kind === "signal"), wf(i, "release").nodes);
  const cs = wf(i, "computedSleepWorkflow").nodes.find((n) => n.kind === "timer");
  const b5 = wf(i, "waitUntilDeadline").nodes.find((n) => n.kind === "timer");
  check("c-17 b-5 a computed sleep has no duration and says it is computed", cs?.durationMs === undefined && cs?.label === "Wait, time computed" && b5?.durationMs === undefined && b5?.label === "Wait, time computed", [cs, b5]);
  i = fld("samples-5-condition-allhandlersfinished-dropped.ts", "b-48-condition-allHandlersFinished-dropped.ts");
  check("samples-5 b-48 condition(allHandlersFinished) is a wait, alone or through a namespace", names(i).includes("onlyDrain") && names(i).includes("onlyDrainNs") && labels(wf(i, "drain")).join() === "Work,Wait until all handlers finished" && has(wf(i, "namedPredicate"), "wait"), names(i));
  i = fld("samples-10-nexus-operations-invisible.ts");
  const nx = wf(i, "startThenWait");
  check("samples-10 Nexus operations are steps, and their result is not a child", wf(i, "echoCaller").nodes[1]?.subtype === "nexus" && wf(i, "echoCaller").nodes[1]?.name === "echo" && nx.nodes[1]?.subtype === "nexus-start" && nx.nodes[2]?.subtype === "nexus-result" && !mm(i, "startThenWait").includes("child"), [wf(i, "echoCaller").nodes, nx.nodes]);
  i = fld("c-19-settimeout-timer.ts");
  check("c-19 setTimeout in workflow code is a durable timer", wf(i, "throttledWorkflow").nodes.find((n) => n.kind === "timer")?.durationMs === 800, wf(i, "throttledWorkflow").nodes);
  i = fld("b-24-package-helper-silent.ts", "b-27-reexported-package-fn-is-step.ts", "b-49-unresolved-handler-kind-guessed.ts", "b-25-unresolved-handler-says-computed.ts");
  check("b-27 a plain function re-exported from a package is not a step and not a workflow", !names(i).includes("pickProvider"), names(i));
  check("b-25 b-49 a handler whose definition is not readable says so, and claims no kind", mm(i, "waitForResponse").includes("handler ? (definition not read)") && !mm(i, "waitForResponse").includes("computed"), mm(i, "waitForResponse"));
  i = analyseFiles({ paths: [join(dir, "b-24-package-helper-silent.ts")], root: dir, workflows: ["runFlowWorkflow"] });
  check("b-24 a workflow whose whole body is a package call, when named: an unknown", unknowns(wf(i, "runFlowWorkflow")).length === 1, i.workflows);

  // Labels
  i = fld("samples-8-url-in-string-read-as-comment.ts", "samples-13-comment-labels-mislead.ts", "b-64-label-drops-object-qualifier.ts");
  check("samples-8 a // inside a string is not a comment", labels(wf(i, "fetchIt")).join() === "Download", labels(wf(i, "fetchIt")));
  check("samples-13 notes to the next developer are not labels", labels(wf(i, "loop")).join() === "Wait 1 min,Any pending?,Continue as new", labels(wf(i, "loop")));
  check("b-64 a comparison says whose id, and a child is not 'Run run'", mm(i, "refreshAll").includes("active id") && labels(wf(i, "refreshAll")).includes("Run refresh service"), mm(i, "refreshAll"));
  const lab = one(`// Take the payment\n await charge(1);\n await ship(1); // this could be slow\n // TODO: retry\n await notify(1);\n // eslint-disable-next-line no-await-in-loop\n await audit(1);\n await refund(1); // Give it back`);
  check("a short comment that names the step is a label; a remark, a TODO and a directive are not", labels(lab).join() === "Take the payment,Ship,Notify,Audit,Give it back", labels(lab));
  check("a negated method reads as one negative", one(`if (!input.judgment.startsWith("APPROVE")) { await refund(1); }`).nodes.some((n) => n.label === "Judgment does not start with APPROVE?") && one(`while (!input.timer.isComplete()) { await charge(1); }`).regions[0]?.label === "While not complete", one(`if (!input.judgment.startsWith("APPROVE")) { await refund(1); }`).nodes.map((n) => n.label));

  // Detection
  i = fld("samples-1-client-function-takes-workflow.ts");
  check("samples-1 client code that starts a workflow by reference does not take it over", names(i) === "realWorkflow", names(i));
  const wrapper = analyseSource(`${PRELUDE}\nexport async function job() { await charge(1); }\nexport async function main(pool: any) { await pool.execute(job); await ship(1); }`).workflows.find((w) => w.name === "main")!;
  check("a local wrapper with a client-like method name does not lose the steps handed to it", labels(wrapper).includes("Charge") && wrapper.regions.some((r) => r.subtype === "callback"), wrapper.nodes.map((n) => n.label));
  i = fld("c-13-client-start-hides-workflow", "b-4-client-execute-in-test-helper");
  check("c-13 b-4 a client or test file beside the workflows changes nothing", names(i) === "broadcast,startVmWorkflow,stopVmWorkflow", names(i));
  i = fld("c-7-client-handle-result.ts", "b-46-non-temporal-functions-detected.ts", "b-23-early-return-false-positive.ts", "b-70-zero-step-function-reported-as-workflow.ts", "c-5-activity-file-false-positive", "b-47-duplicate-warning-for-non-workflow");
  check("b-23 b-46 b-47 b-70 c-5 c-7 code with no Temporal step is not a workflow, and earns no warning", i.workflows.length === 0 && !i.diagnostics.some((d) => d.severity === "warning"), [names(i), i.diagnostics]);
  i = fld("c-12-same-name-activity");
  check("c-12 an activity that shares its workflow's name is not a second workflow", names(i) === "syncAccount" && i.diagnostics.length === 0, [names(i), i.diagnostics]);
  i = fld("samples-12-reexported-workflows-not-found/index.ts");
  check("samples-12 the Worker's entry file: re-exports are followed, under the exported names", names(i) === "Pinned,order", names(i));
  check("samples-12 the directory lists each function once, under its own name, and says the other", names(fld("samples-12-reexported-workflows-not-found")) === "order,pinnedImpl" && fld("samples-12-reexported-workflows-not-found").diagnostics.some((d) => d.message.includes('"Pinned"')), fld("samples-12-reexported-workflows-not-found"));
  check("b-28 b-45 barrels: export * and named re-exports", names(fld("b-28-barrel-entry-finds-nothing.ts")) === "aliasA,workflowB" && names(fld("b-45-barrel-entry/index.ts")) === "orderWorkflow", names(fld("b-28-barrel-entry-finds-nothing.ts")));
  check("b-69 a barrel that renames, aliases through a namespace, destructures and wraps", names(fld("b-69-barrel-entry-detection/index.ts")).split(",").sort().join() === "applyArchiveWorkflow,cleanupArchiveWorkflow,orderWorkflow,prepareArchiveWorkflow,refundWorkflow,syncWrapperWorkflow", names(fld("b-69-barrel-entry-detection/index.ts")));
  check("c-6 a workflow imported and exported again by the entry file", names(fld("c-6-reexported-workflow/workflows.ts")).split(",").sort().join() === "childFlow,parentFlow", names(fld("c-6-reexported-workflow/workflows.ts")));
  i = fld("b-44-non-async-workflow-missed.ts", "b-22-workflow-called-by-workflow-dropped.ts", "c-20-workflow-also-called-directly.ts");
  check("b-44 a workflow need not be async", names(i).includes("cleanupWorkflow") && names(i).includes("purgeWorkflow"), names(i));
  check("b-22 c-20 a workflow another workflow also calls is still listed", ["updateOne", "updateAll", "runPipeline", "testRun", "scheduleRun"].every((n) => names(i).split(",").includes(n)), names(i));
  check("samples-14 a directory scan reads .js workflow files", names(fld("samples-14-dir-scan-skips-js")) === "example", names(fld("samples-14-dir-scan-skips-js")));
  check("b-67 a package.json imports alias is followed without a tsconfig", labels(wf(fld("b-67-package-imports-alias/src/workflow.ts"), "backup")).join() === "Run backup,Deliver report", fld("b-67-package-imports-alias/src/workflow.ts"));
  const dflt = analyseSource(`${PRELUDE}\nexport default async function () { await charge(1); }`);
  check("an anonymous default export is the workflow named default", dflt.workflows[0]?.name === "default");
  const twice = analyseSource(`${PRELUDE}\nexport async function a() { await charge(1); }`, { fileName: "/p/src/a.ts", files: { "/p/src/x.test.ts": "" } });
  check("a path under the root is relative to it", twice.workflows[0]?.loc.file === "a.ts");
  const outside = analyseFiles({ paths: [join(dir, "samples-8-url-in-string-read-as-comment.ts")], cwd: tmpdir() });
  check("a path outside the working directory is never absolute", outside.workflows[0]?.loc.file === "samples-8-url-in-string-read-as-comment.ts", outside.workflows[0]?.loc);
  const again = analyseSource(`${PRELUDE}\nexport async function a() { await charge(1); }`, { files: { "b.ts": "" }, workflows: ["a"] });
  check("a name the output printed is accepted back", again.workflows[0]?.name === "a");
  const quiet = analyseSource(`import { log } from "@temporalio/workflow";\nimport { run } from "./agent";\nexport async function agentWorkflow(q: string) { return run(q); }`, { files: { "agent.ts": "export function run(q: string) { return q; }" } });
  check("a function in a workflow module with nothing to draw is said, with a pointer to adapters", quiet.workflows.length === 0 && quiet.diagnostics.some((d) => d.severity === "info" && d.message.includes("agentWorkflow") && d.message.includes("docs/adapters.md")), quiet.diagnostics);

  // The invariant, over everything in the field directory.
  const all = fld(".");
  const bad = all.workflows.flatMap((w) => orphans(w).map((id) => id));
  check(`every node of all ${all.workflows.length} field workflows is reachable from the start, or sits in a handler or compensation`, bad.length === 0, bad);
  check("every field diagram passes the Mermaid lint and the schema", all.workflows.every((w) => lintMermaid(toMermaid(w)).length === 0) && validate(JSON.parse(readFileSync(join(pkg, "schema/ir.schema.json"), "utf8")), JSON.parse(toJSON(all))).length === 0, all.workflows.filter((w) => lintMermaid(toMermaid(w)).length > 0).map((w) => lintMermaid(toMermaid(w))));
  check("the invariant holds for every inline workflow in this file", inlineOrphans.length === 0, inlineOrphans);
  check("no decision in this file has arms that all lead to the same place", inlineIdle.length === 0, inlineIdle);
  { const two = analyseSource(`import { log } from "@temporalio/workflow";\nexport * from "./b";\nexport async function first(q: string) { return q; }`, { files: { "b.ts": `import { log } from "@temporalio/workflow";\nexport async function second(q: string) { return q; }` } });
    const notes = two.diagnostics.filter((d) => d.message.includes("not listed"));
    check("the pointer to the adapter docs is given once per run", notes.length === 2 && notes.filter((d) => d.message.includes("docs/adapters.md")).length === 1, two.diagnostics.map((d) => d.message)); }
  { const cap = one(`const t = Math.min(input.ms, 12 * 60 * 60_000); await sleep(t); await sleep(Math.min(5000, input.left));`);
    const ts2 = cap.nodes.filter((n) => n.kind === "timer");
    check("c-20 a sleep capped with Math.min is computed: no duration in the label, the cap on line two", ts2.length === 2 && ts2.every((n) => n.label === "Wait, time computed" && (n.detail ?? "").includes("at most") && n.durationMs === undefined), ts2.map((n) => [n.label, n.detail]));
    const lp = one(`// Handle the lot\nfor (const x of input.items) { await charge(x); }\n// Everything at once\nawait Promise.all(input.items.map((x) => ship(x)));\n// Drain the queue\nwhile (input.more) { await refund(1); }`);
    check("c-5 a comment on a loop or a parallel region keeps the structural word", lp.regions.map((r) => r.label).join("|") === "For each: Handle the lot|In parallel: Everything at once|Repeat: Drain the queue", lp.regions.map((r) => r.label));
    const hl = one(`await loadAll(input.items); await sendAll(input.items);`, `async function loadAll(xs: string[]) { for (const x of xs) { await charge(x); } }\nasync function sendAll(xs: string[]) { await Promise.all(xs.map((x) => ship(x))); }`);
    check("S6 a helper that is one loop or one parallel region names its frame", hl.regions.map((r) => r.label).join("|") === "Load all: for each x|Send all: for each x, in parallel", hl.regions.map((r) => r.label));
    const br = one(`for (let k = 0; k < 9; k++) { await charge(k); if (!(await ship(k))) { break; } } for (const x of input.items) { await refund(x); if (input.stop) break; } await notify(1);`);
    const exits = br.nodes.filter((n) => n.kind === "end" && n.subtype === "break");
    check("c-15 a trailing if (..) break is a way out of the loop", exits.length === 2 && exits.every((x) => br.edges.some((e) => e.from === x.id)) && orphans(br).length === 0, toMermaid(br)); }
  { const endsOf = (body: string) => { const w = one(body); return w.nodes.filter((n) => n.kind === "end").map((n) => `${w.nodes.find((x) => w.edges.some((e) => e.to === n.id && e.from === x.id))?.name ?? "?"}>${n.subtype}`).join(","); };
    check("every path visibly ends: a straight line with a final return gets an End", endsOf(`await charge(1); await ship(1); return 1;`) === "ship>return", endsOf(`await charge(1); await ship(1); return 1;`));
    check("every path visibly ends: success after a try whose catch rethrows gets an End, the failure a Fail", endsOf(`await charge(1); try { await ship(1); } catch (e) { await refund(1); throw e; } return "done";`).split(",").sort().join(",") === "refund>fail,ship>return", endsOf(`await charge(1); try { await ship(1); } catch (e) { await refund(1); throw e; } return "done";`));
    check("no End after continue-as-new or a loop that never exits", endsOf(`await charge(1); return continueAsNew<typeof main>(input);`) === "" && endsOf(`for (;;) { await charge(1); }`) === "", [endsOf(`await charge(1); return continueAsNew<typeof main>(input);`), endsOf(`for (;;) { await charge(1); }`)]); }
  { const lab = (c: string) => steps(one(`// ${c}\nawait charge(1);`))[0]?.label;
    check("a comment label drops a list marker and a closing aside in brackets", lab("2) Take the payment (survives restarts).") === "Take the payment" && lab("- Take the payment") === "Take the payment" && lab("1. Take the payment") === "Take the payment", [lab("2) Take the payment (survives restarts)."), lab("- Take the payment")]);
    const t = analyseSource(`${PRELUDE}\n/**\n * Charges the customer and then\n * ships the order. Second sentence here.\n *\n * More.\n */\nexport async function main() { await charge(1); }`).workflows[0]!;
    check("a workflow title is the first sentence of the doc comment, also when it wraps", t.title === "Charges the customer and then ships the order", t.title); }
  { const plain = one(`await charge(1); if (input.a) { await ship(1); return; } await refund(1);`);
    const ends = plain.nodes.filter((n) => n.kind === "end");
    check("the normal path ends in an End node, as an early return does", ends.length === 2 && plain.edges.some((e) => plain.nodes.find((n) => n.id === e.from)?.name === "refund" && e.to === "main/end#1") && !one(`while (true) { await charge(1); }`).nodes.some((n) => n.kind === "end"), plain.nodes.map((n) => n.id)); }
  { const bigSrc = `${PRELUDE}\nexport async function main(input: any) { ${Array.from({ length: 900 }, (_, k) => `if (input.a${k}) { await charge(${k}); } else { await refund(${k}); }`).join(" ")} }`;
    const big = analyseSource(bigSrc);
    check("a workflow whose Mermaid text is over what Mermaid draws gets a warning that says so", toMermaid(big.workflows[0]!).length > 45000 && big.diagnostics.some((d) => d.severity === "warning" && d.message.includes("maxTextSize")) && !analyseSource(`${PRELUDE}\nexport async function main() { await charge(1); }`).diagnostics.some((d) => d.message.includes("maxTextSize")), big.diagnostics); }
}

done();
