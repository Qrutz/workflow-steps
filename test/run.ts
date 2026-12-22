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
import { analyseSource, check as checkIR, diffIR, formatDiff, overlay, toMermaid, toJSON, withStepSummary, matchPath, parseDuration, IR_VERSION } from "../src/index.js";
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
function ir(body: string, prelude = "", files: Record<string, string> = {}, config?: StepsConfig): StepsIR {
  return analyseSource(`${PRELUDE}\n${prelude}\nexport async function main(input: any) {\n${body}\n}`, { files, ...(config ? { config } : {}) });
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
  check("a computed duration is not guessed", steps(t)[3]?.durationMs === undefined && steps(t)[3]?.label === "Wait a while", steps(t)[3]);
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
  check("waiting for handlers to finish is housekeeping, not a step", steps(hk).length === 1, labels(hk));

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
  check("a guard that only throws is invisible", !has(throwOnly, "decision") && !has(throwOnly, "end"), throwOnly.nodes.map((n) => n.label));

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
  check("a loop adds no back edge: the region says it repeats", loop.edges.every((e) => e.kind === "flow") && !loop.edges.some((e) => e.from === steps(loop)[1]!.id && e.to === steps(loop)[0]!.id), loop.edges.map((e) => e.id));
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
  check("the compensation is not wired into the main line by an edge", saga.edges.every((e) => !e.to.startsWith(comp!.id) || e.from.startsWith(comp!.id)), saga.edges.map((e) => e.id));

  const stop = one(`try { await charge(1); await ship(1); } catch (err) { if (!isCancellation(err)) throw err; await CancellationScope.nonCancellable(async () => { await refund(1); }); throw err; }`);
  check("a catch that only lets a cancellation through is an on-cancel compensation", region(stop, "compensation")[0]?.subtype === "on-cancel" && region(stop, "scope").length === 0 && steps(stop).some((n) => n.label === "Refund" && n.region === region(stop, "compensation")[0]!.id), stop.regions);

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
  check("a helper's early return is a decision: the step after it is conditional", steps(helper).filter((n) => n.kind !== "decision").length === 1 && steps(helper).some((n) => n.name === "charge") && has(helper, "decision") && !has(helper, "end"), helper.nodes.map((n) => n.label));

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
  const d = diffIR(ir(base), ir(base.replace("for (const line of lines)", "await acts.packOrder(input.id);\n  for (const line of lines)")));
  check("diff reports exactly the inserted step", d.workflows[0]!.added.map((n) => n.id).join() === "main/activity:packOrder#1" && d.workflows[0]!.removed.length === 0 && d.workflows[0]!.changed.length === 0, d.workflows[0]);
  check("diff ignores moved code", diffIR(ir(base), ir(`\n\n\n${base}`)).same === true);
  const relabel = diffIR(ir(base), ir(base.replace("await charge(input.id);", "// Take the payment\n  await charge(input.id);")));
  check("diff reports a changed label as a change, not as remove + add", relabel.workflows[0]!.changed.length === 1 && relabel.workflows[0]!.changed[0]!.fields.some((f) => f.field === "label" && f.after === "Take the payment") && /~ Take the payment/.test(formatDiff(relabel)), relabel.workflows[0]);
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
  const tricky = toMermaid(ir(`// Say "hi" <b>now</b> | 50% & more #1 \`x\`\n await charge(1); if (input.a < 3 && input.b !== "x|y") { await ship(1); }`));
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
  const block = /```mermaid\n([\s\S]*?)```/.exec(readme)?.[1];
  check("the diagram in the README is the real output for that fixture", block === toMermaid(mt), block ? firstDiff(block, toMermaid(mt)) : "no mermaid block");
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

done();
