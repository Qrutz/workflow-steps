// The diff: the words for each kind of change, the picture, git refs, the size cap,
// and the shell of the GitHub Action run against a fake `gh`. Offline.

import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { analyseSource, diffIR, formatDiff, toJSON, DIFF_MARKER, GITHUB_COMMENT_LIMIT } from "../src/index.js";
import type { Change, IRDiff, StepsIR } from "../src/index.js";
import { toDiffMermaid } from "../src/diff-mermaid.js";
import { analyseRef, GitError } from "../src/git.js";
import { runDiff } from "../src/cli/diff.js";
import { UsageError } from "../src/cli/args.js";
import { check, done, lintMermaid, section } from "./harness.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");

const PRELUDE = `import { proxyActivities, sleep, condition, defineSignal, defineUpdate, defineQuery, setHandler, executeChild, startChild, patched, deprecatePatch } from "@temporalio/workflow";
import type * as activities from "./activities";
const { charge, refund, ship, notify, audit } = proxyActivities<typeof activities>({ startToCloseTimeout: "1 minute" });
const acts = proxyActivities<typeof activities>({ startToCloseTimeout: "1 minute" });
const approve = defineSignal("approve"); const cancel = defineSignal("cancel"); const status = defineQuery("status");`;
const ir = (body: string, name = "main"): StepsIR => analyseSource(`${PRELUDE}\nexport async function ${name}(input: any) {\n${body}\n}`, { sites: false });
const diff = (a: string, b: string): IRDiff => diffIR(ir(a), ir(b));
/** The sentences of the one changed workflow. */
const says = (a: string, b: string): string[] => diff(a, b).workflows[0]?.changes.map((c) => c.text) ?? [];
const changes = (a: string, b: string): Change[] => diff(a, b).workflows[0]?.changes ?? [];
const same = (got: string[], want: string[]) => JSON.stringify(got) === JSON.stringify(want);

/** lintMermaid knows the plain diagram. The diff adds three line kinds, checked here and then taken out. */
function lintDiffMermaid(text: string): string[] {
  const errors: string[] = [];
  const kept: string[] = [];
  const links = (text.match(/^ {2}\S+ (-->|-\.->|~~~)/gm) ?? []).length;
  for (const l of text.split("\n")) {
    const t = l.trim();
    let m: RegExpExecArray | null;
    if (/^style (r|hr)\d+ [\w\-:,# .]+$/.test(t)) continue;
    if (/^[A-Za-z]\w* ~~~ [A-Za-z]\w*$/.test(t)) continue;
    if ((m = /^linkStyle ([\d,]+) [\w\-:,# .]+$/.exec(t))) { for (const k of m[1]!.split(",")) if (Number(k) >= links) errors.push(`linkStyle index ${k} of ${links} links`); continue; }
    if (t.startsWith("classDef ") && !/^classDef \w+ [\w\-: ,#.]+$/.test(t)) errors.push(`bad classDef: ${t}`);
    kept.push(l);
  }
  for (const m of text.matchAll(/:::(\w+)/g)) if (!new RegExp(`classDef ${m[1]} `).test(text)) errors.push(`class without a classDef: ${m[1]}`);
  // The legend names every status in the picture, and none that is not there.
  const colour: Record<string, string> = { added: "#1a7f37", removed: "#cf222e", changed: "#9a6700", moved: "#0969da" };
  for (const [status, stroke] of Object.entries(colour)) {
    const inUse = new RegExp(`\\S:::${status}\\b`).test(text.replace(/key_\w+\[[^\n]*/g, "")) || new RegExp(`^ *style \\w+ stroke:${stroke}`, "m").test(text);
    if (inUse !== text.includes(`key_${status}[`)) errors.push(`legend and picture disagree about "${status}"`);
  }
  return [...errors, ...lintMermaid(kept.join("\n"))];
}

// ─── Words ───────────────────────────────────────────────────────────────────────

section("diff: one sentence per change");
{
  const base = `await charge(1); await ship(1); await notify(1);`;
  check("no change is no diff, and moved code is no change", diff(base, base).same && diff(base, `\n\nconst unused = 1;\n${base}\nconsole.log(unused);`).same && formatDiff(diff(base, base)) === "No step changes.\n");

  check("a new activity: where it was added", same(says(base, `await charge(1); await audit(1); await ship(1); await notify(1);`), ['Added activity "Audit" after "Charge".']), says(base, `await charge(1); await audit(1); await ship(1); await notify(1);`));
  check("a new first step is added at the start", same(says(base, `await audit(1); ${base}`), ['Added activity "Audit" at the start.']));
  check("a removed step: where it was", same(says(base, `await charge(1); await notify(1);`), ['Removed activity "Ship" (was after "Charge").']));
  check("a child workflow call", same(says(base, `${base} await executeChild("report");`), ['Added child workflow "Run report" after "Notify".']), says(base, `${base} await executeChild("report");`));

  const tried = `await charge(1); try { await ship(1); await acts.label(1); } catch (e) { await refund(1); throw e; } await notify(1);`;
  check("added inside a try: after what, inside what", same(says(tried, tried.replace("await ship(1);", "await ship(1); await audit(1);")), ['Added activity "Audit" after "Ship", inside the block "Compensated on failure".']), says(tried, tried.replace("await ship(1);", "await ship(1); await audit(1);")));
  check("added inside the compensation", same(says(tried, tried.replace("await refund(1);", "await refund(1); await audit(1);")), ['Added activity "Audit" after "Put the money back", inside the compensation "If a step fails".']) || /inside the compensation "If a step fails"\.$/.test(says(tried, tried.replace("await refund(1);", "await refund(1); await audit(1);"))[0] ?? ""), says(tried, tried.replace("await refund(1);", "await refund(1); await audit(1);")));

  const branch = says(base, `await charge(1); if (input.gift) { await acts.wrap(1); await ship(1); } await notify(1);`);
  check("a step that moved into a new branch: the branch is added, the step is moved, not removed and added", same(branch, [
    'Added branch "Gift set?" after "Charge", with 1 new step: "Wrap".',
    'Moved activity "Ship": now after "Wrap", inside the "yes" arm of the new branch "Gift set?" (was after "Charge").',
  ]), branch);
  const unbranch = says(`await charge(1); if (input.gift) { await ship(1); } await notify(1);`, base);
  check("a step that moved out of a branch", same(unbranch, ['Removed branch "Gift set?" (was after "Charge").', 'Moved activity "Ship": now after "Charge" (was first inside the "yes" arm of the removed branch "Gift set?").']), unbranch);

  const looped = `await charge(1); for (const l of input.lines) { await ship(l); } await notify(1);`;
  for (const [title, changed, arm] of [
    ["the new arm holds a variant of the old loop", `await charge(1); if (input.ab) { for (const l of input.lines) { await ship(l); await audit(l); } } else { for (const l of input.lines) { await ship(l); } } await notify(1);`, "no"],
    ["the old loop is the yes arm", `await charge(1); if (input.ab) { for (const l of input.lines) { await ship(l); } } else { await audit(1); } await notify(1);`, "yes"],
  ] as const) {
    const d = diff(looped, changed);
    const c = d.workflows[0]!.changes;
    const picture = toDiffMermaid(ir(looped).workflows[0]!, ir(changed).workflows[0]!);
    check(`old steps kept whole in one arm of a new branch pair with that arm (${title})`, c.length === 2 && c[0]!.type === "added" && c[1]!.text === `Moved loop "For each line": now first inside the "${arm}" arm of the new branch "Ab set?" (was after "Charge").` && c[1]!.replay === "one-arm", c.map((x) => [x.text, x.replay]));
    check(`and the kept arm is not drawn as added: only the other arm is (${title})`, /subgraph r\d+\["#gt; For each line"\]\n\s+n\d+\["Ship"\]\n/.test(picture) && (picture.match(/:::added/g) ?? []).length === (title.startsWith("the new arm") ? 4 : 3) && lintDiffMermaid(picture).length === 0, picture);
    check(`and the replay note says what holds, not more (${title})`, d.workflows[0]!.replay.affected === 2 && d.workflows[0]!.replay.oneArm === 1 && formatDiff(d).includes("Replay: 2 step changes alter the commands this workflow sends. None is behind patched(). 1 of them keeps the old steps unchanged in one arm of a new branch: an open execution replays the same commands only if it takes that arm."), formatDiff(d));
  }
  const partly = changes(looped, `await charge(1); if (input.ab) { await audit(1); } else { for (const l of input.lines) { await ship(l); } await refund(1); } await notify(1);`);
  check("an arm that holds more than the old steps is not called unchanged", partly.find((x) => x.type === "moved")?.replay === "ungated", partly.map((x) => [x.text, x.replay]));
  const loop = says(base, `await charge(1); for (const l of input.lines) { await ship(l); } await notify(1);`);
  check("a step that moved into a loop", same(loop, ['Added loop "For each line" after "Charge".', 'Moved activity "Ship": now first inside the new loop "For each line" (was after "Charge").']), loop);

  const par = says(`await Promise.all([charge(1), ship(1), notify(1)]);`, `await Promise.all([charge(1), ship(1)]); await notify(1);`);
  check("a step that moved out of a parallel block", same(par, ['Removed branch 3 of "In parallel".', 'Moved activity "Notify": now after "In parallel" (was first inside branch 3 of "In parallel").']), par);

  const wrap = changes(base, `await charge(1); try { await ship(1); await notify(1); } catch (e) { await refund(1); throw e; }`);
  check("steps wrapped in a try are one sentence, and are not counted as a replay risk: they run in the same order", wrap.length === 3 && wrap[1]!.text === 'Moved 2 steps ("Ship", "Notify"): now first inside the new block "Compensated on failure" (were after "Charge").' && wrap[1]!.replay === undefined && wrap[1]!.also?.length === 1 && wrap[2]!.replay === "ungated", wrap.map((c) => [c.text, c.replay]));

  check("reordering is a move", same(says(base, `await charge(1); await notify(1); await ship(1);`), ['Moved activity "Ship": now after "Notify" (was after "Charge").']), says(base, `await charge(1); await notify(1); await ship(1);`));

  check("a changed timer duration", same(says(`await charge(1); await sleep("5 minutes"); await ship(1);`, `await charge(1); await sleep("1 hour"); await ship(1);`), ['Changed timer "Wait 5 minutes": the duration is now 1 hour (was 5 minutes).']));
  check("a changed condition", same(says(`if (input.amount > 100) { await audit(1); } await ship(1);`, `if (input.amount > 500) { await audit(1); } await ship(1);`), ['Changed branch "Amount over 100?": the condition is now "Amount over 500?".']));

  const wait = `let ok = false; setHandler(approve, () => { ok = true; });`;
  const timed = (d: string) => `${wait} if (!(await condition(() => ok, "${d}"))) { await refund(1); return; } await ship(1);`;
  check("a changed timeout", same(says(timed("2 days"), timed("7 days")), ['Changed wait "Wait for approve": the timeout is now 7 days (was 2 days).']));
  const gained = says(`${wait} await condition(() => ok); await ship(1);`, timed("2 days"));
  check("a wait that gained a timeout arm", gained.includes('Changed wait "Wait for approve": it now gives up after 2 days.') && gained.includes('Added activity "Refund" first inside the "timed out" arm of "Wait for approve".'), gained);

  const handlers = says(`${wait} await charge(1);`, `let c = false; setHandler(cancel, () => { c = true; }); setHandler(status, () => c); await charge(1);`);
  check("handlers added and removed", same(handlers, ['Added signal handler "cancel".', 'Added query handler "status".', 'Removed signal handler "approve".']), handlers);

  const unknown = changes(`await charge(1); await ship(1);`, `await charge(1); await acts[input.name](1);`);
  check("a step that became unknown says so, with the reason", unknown.length === 1 && unknown[0]!.type === "replaced" && /^Replaced activity "Ship" with unresolved step "[^"]+" \(after "Charge"\)\. It cannot be resolved: .+\.$/.test(unknown[0]!.text), unknown);

  check("one step swapped for another at the same place is a replacement", same(says(base, `await charge(1); await acts.shipV2(1); await notify(1);`), ['Replaced activity "Ship" with activity "Ship v2" (after "Charge").']));
  const relabel = changes(base, `// Take the payment\nawait charge(1); await ship(1); await notify(1);`);
  check("a changed label is a change, not remove + add, and is marked cosmetic", relabel.length === 1 && relabel[0]!.text === 'Relabelled activity "Charge" as "Take the payment".' && relabel[0]!.cosmetic === true && relabel[0]!.replay === undefined && relabel[0]!.fields!.some((f) => f.field === "label" && f.after === "Take the payment"), relabel);
  check("a child that is no longer awaited", same(says(`await executeChild("report");`, `await startChild("report");`), ['Changed child workflow "Run report": it is now started without waiting for its result.']), says(`await executeChild("report");`, `await startChild("report");`));

  const order = says(`await sleep("5 minutes"); await charge(1); await ship(1);`, `await sleep("1 hour");\n// Take it\nawait charge(1); await audit(1); await ship(1);`);
  check("most important first: steps, then changed steps, then labels", same(order, ['Added activity "Audit" after "Take it".', 'Changed timer "Wait 5 minutes": the duration is now 1 hour (was 5 minutes).', 'Relabelled activity "Charge" as "Take it".']), order);
}

section("diff: alignment says nothing false");
{
  const base = `await charge(1); await ship(1); if (input.x) { await ship(2); } await notify(1); await ship(3);`;
  const d = diff(base, `await ship(0); ${base}`);
  const c = d.workflows[0]!.changes;
  check("an earlier call of the same activity renumbers the later ones; the diff is one insertion", c.length === 1 && c[0]!.type === "added" && c[0]!.text === 'Added activity "Ship" at the start.' && c[0]!.item.id === "main/activity:ship#1", c);
  const mid = changes(base, base.replace("await notify(1);", "await ship(9); await notify(1);"));
  check("the same in the middle: one insertion, placed", mid.length === 1 && mid[0]!.type === "added" && /^Added activity "Ship" after /.test(mid[0]!.text), mid);
  const structure = changes(`if (input.a) { await charge(1); } if (input.b) { await ship(1); }`, `if (input.n) { await audit(1); } if (input.a) { await charge(1); } if (input.b) { await ship(1); }`);
  check("a new branch before two others shifts their ids; the diff is one added branch", structure.length === 1 && structure[0]!.text === 'Added branch "N set?" at the start, with 1 new step: "Audit".', structure);

  // Two readings: Notify moved from the catch into the try, or one was added and the other replaced.
  const twoReadings = says(
    `try { await ship(1); await charge(1); } catch (e) { await refund(1); await notify(1); throw e; }`,
    `try { await ship(1); await notify(1); await charge(1); } catch (e) { await refund(1); await audit(1); throw e; }`,
  );
  check("a step with two readings (moved, or replaced where it stood) gets neither: removed and added", twoReadings.every((s) => /^(Added|Removed) /.test(s)) && twoReadings.length === 3, twoReadings);
  const twoCandidates = says(`await ship(1); await ship(2); await charge(1);`, `await charge(1); if (input.x) { await ship(1); } else { await ship(2); await audit(1); }`);
  check("two candidates for a move means no move is claimed", !twoCandidates.some((s) => /^Moved/.test(s)), twoCandidates);

  const helper = (body: string) => analyseSource(`${PRELUDE}\nasync function settle() { ${body} }\nexport async function main(input: any) { await charge(1); await settle(); await notify(1); }`, { sites: false });
  const inlined = diffIR(helper(`await ship(1); await audit(1);`), ir(`await charge(1); await ship(1); await audit(1); await notify(1);`));
  check("steps that only left a helper function did not move", inlined.workflows[0]!.changes.every((x) => x.type !== "moved" && x.replay === undefined), inlined.workflows[0]?.changes.map((x) => x.text));

  const renamed = diffIR(ir(`await charge(1); await ship(1);`, "oldName"), ir(`await charge(1); await ship(1);`, "newName"));
  check("a workflow that only changed its name is renamed", renamed.workflows.length === 1 && renamed.workflows[0]!.status === "renamed" && renamed.workflows[0]!.renamedFrom === "oldName" && /Renamed from "oldName"\. No step changes\./.test(formatDiff(renamed)) && /need a worker that still registers that name/.test(formatDiff(renamed)), formatDiff(renamed));
  const renamedAndChanged = diffIR(ir(`await charge(1); await ship(1);`, "oldName"), ir(`await charge(1); await audit(1);`, "newName"));
  check("a renamed workflow that also changed is removed and added", same(renamedAndChanged.workflows.map((w) => `${w.name}:${w.status}`), ["newName:added", "oldName:removed"]) && renamedAndChanged.summary.added === 1 && renamedAndChanged.summary.removed === 1, renamedAndChanged.workflows);
}

{
  // Two files that each export `run`: the analyser lists them as "run" and "run~2", in file order.
  const wf = (name: string, file: string, body: string) => { const w = analyseSource(`${PRELUDE}\nexport async function run(input: any) {\n${body}\n}`, { sites: false, fileName: `/${file}` }).workflows[0]!; return { ...w, name }; };
  const one = { ...ir(""), workflows: [wf("run", "b.ts", "await charge(1);"), wf("run~2", "c.ts", "await ship(1);")] };
  const two = { ...ir(""), workflows: [wf("run", "a.ts", "await audit(1);"), wf("run~2", "b.ts", "await charge(1);"), wf("run~3", "c.ts", "await ship(1); await notify(1);")] };
  const d = diffIR(one, two);
  check("workflows that share a name pair by file, so a new file does not shift the others", same(d.workflows.map((w) => `${w.name}:${w.status}:${w.file.after}`), ["run~3:changed:c.ts", "run:added:a.ts"]) && d.summary.unchanged === 1 && d.workflows[0]!.changes[0]!.text === 'Added activity "Notify" after "Ship".', d.workflows);
}

section("diff: the replay note");
{
  const base = `await charge(1); await ship(1); await notify(1);`;
  const text = (a: string, b: string, opts = {}) => formatDiff(diff(a, b), opts);
  const plainAdd = text(base, `await charge(1); await audit(1); await ship(1); await notify(1);`);
  check("an added step is counted, and the explanation is printed once", /Replay: 1 step change alters the commands this workflow sends\. It is not behind patched\(\)\./.test(plainAdd) && (plainAdd.match(/non-determinism/g) ?? []).length === 1 && / can /.test(plainAdd) && !/ will /.test(plainAdd), plainAdd);
  check("--no-replay-note turns it off", !/Replay/.test(text(base, `await charge(1); await audit(1); await ship(1); await notify(1);`, { replayNote: false })));
  check("a changed timer or condition gets no replay note", !/Replay/.test(text(`await sleep("1 hour"); await ship(1);`, `await sleep("2 hours"); await ship(1);`)));

  const gated = diff(base, `await charge(1); if (patched("fast-ship")) { await acts.shipFast(1); } else { await ship(1); } await notify(1);`);
  const g = gated.workflows[0]!;
  check("new code in the patched arm and old code moved to the original arm: all behind the gate", g.replay.affected === 2 && g.replay.gated === 2 && g.replay.patches[0]!.id === "fast-ship" && g.replay.patches[0]!.new === true && g.changes.every((c) => c.replay === "gated"), g);
  check("and the note says so, with no warning", /Replay: Both step changes are behind patched\("fast-ship"\), added in this change\./.test(formatDiff(gated)) && !/non-determinism/.test(formatDiff(gated)), formatDiff(gated));
  const reordered = diff(base, `if (patched("reorder")) { await ship(1); await charge(1); } else { await charge(1); await ship(1); } await notify(1);`).workflows[0]!;
  check("a gate whose two arms hold the same steps in another order is still fully gated", reordered.replay.affected === reordered.replay.gated && reordered.replay.gated > 0, reordered.changes.map((c) => [c.text, c.replay]));
  const mixed = diff(base, `await audit(1); await charge(1); if (patched("fast-ship")) { await acts.shipFast(1); } else { await ship(1); } await notify(1);`);
  check("a change outside the gate is counted as outside", mixed.workflows[0]!.replay.affected === 3 && mixed.workflows[0]!.replay.gated === 2 && /2 of them are behind patched\("fast-ship"\)/.test(formatDiff(mixed)), formatDiff(mixed));
  const editedOriginal = diff(`if (patched("p")) { await ship(1); } else { await charge(1); }`, `if (patched("p")) { await ship(1); } else { await charge(1); await audit(1); }`).workflows[0]!;
  check("a step added to the original arm of a gate is not behind it", editedOriginal.changes[0]!.replay === "ungated", editedOriginal.changes);
}

// ─── Output formats ──────────────────────────────────────────────────────────────

section("diff: JSON, Markdown and the picture");
const before = ir(`let ok = false; setHandler(approve, () => { ok = true; });\nawait charge(1); await sleep("5 minutes"); await ship(1); for (const l of input.lines) { await acts.pack(l); } await notify(1);`);
const after = ir(`let ok = false; setHandler(cancel, () => { ok = true; });\nawait charge(1); await sleep("1 hour"); if (input.gift) { await acts.wrap(1); await ship(1); } await audit(1);`);
{
  const d = diffIR(before, after);
  const w = d.workflows[0]!;
  check("the JSON is plain data with a stable shape", same(Object.keys(d), ["same", "summary", "workflows"]) && same(Object.keys(w), ["name", "status", "file", "steps", "changes", "replay"]) && JSON.stringify(JSON.parse(JSON.stringify(d))) === JSON.stringify(d) && w.changes.every((c) => typeof c.text === "string" && typeof c.markdown === "string" && c.item.id.length > 0) && !/[\u0001\u0002]/.test(JSON.stringify(d)) && w.changes.some((c) => c.where?.inside[0]?.text === 'the "yes" arm of the new branch "Gift set?"'), [Object.keys(d), Object.keys(w)]);
  check("unchanged workflows are counted, not listed", diffIR({ ...before, workflows: [...before.workflows, ...ir("await ship(1);", "other").workflows] }, { ...after, workflows: [...after.workflows, ...ir("await ship(1);", "other").workflows] }).summary.unchanged === 1);

  const m = toDiffMermaid(before.workflows[0]!, after.workflows[0]!);
  check("the picture is well-formed Mermaid", lintDiffMermaid(m).length === 0, lintDiffMermaid(m));
  check("added, removed, changed and moved steps each have a class, a sign and a legend entry", ["added", "removed", "changed", "moved"].every((s) => new RegExp(`:::${s}\\b`).test(m) && new RegExp(`classDef ${s} `).test(m) && new RegExp(`key_${s}\\["(\\+|-|~|#gt;) ${s}"\\]`).test(m)), m);
  check("a removed step is drawn, dashed, and tied to where it stood", /n\d+\["- Notify"\]:::removed/.test(m) && /classDef removed [^\n]*stroke-dasharray/.test(m) && /-\.-> n\d+\n/.test(m) && /linkStyle [\d,]+ stroke:#cf222e/.test(m), m);
  check("a removed region is drawn with its border dashed", /subgraph r\d+\["- For each line"\]/.test(m) && /style r\d+ stroke:#cf222e[^\n]*stroke-dasharray/.test(m), m);
  check("every class sets fill, border and text colour, so it reads on light and dark", (m.match(/classDef (added|removed|changed|moved) fill:#\w+,stroke:#\w+,color:#\w+/g) ?? []).length === 4, m);
  check("handlers that came and went are in the picture", /\(\["\+ signal cancel"\]\):::added/.test(m) && /\(\["- signal approve"\]\):::removed/.test(m), m);
  check("nothing to mark means no legend", !/legend/.test(toDiffMermaid(before.workflows[0]!, before.workflows[0]!)));
  const hostile = toDiffMermaid(ir(`await charge(1);`).workflows[0]!, ir(`// say "hi" <b>now</b> \`x\`\nawait charge(1); if (input.a > 1 && input.b < 2) { await ship(1); }`).workflows[0]!);
  check("labels with quotes, angle brackets and backticks stay well-formed", lintDiffMermaid(hostile).length === 0, [lintDiffMermaid(hostile), hostile]);

  const md = formatDiff(d, { format: "markdown", diagrams: { main: m }, compared: "`main` with the working tree" });
  check("Markdown starts with the hidden marker a bot finds its comment by", md.startsWith(`${DIFF_MARKER}\n`) && DIFF_MARKER === "<!-- workflow-steps-diff -->");
  check("Markdown has the summary line, the workflow, a list and the picture in a fenced block", /\*\*1 workflow changed\.\*\* Compared `main` with the working tree\./.test(md) && /#### main `workflow\.ts`/.test(md) && /\n- Added branch `Gift set\?` after `Wait 1 hour`/.test(md) && /```mermaid\nflowchart TD\n[\s\S]+\n```/.test(md), md);
  check("a large picture is folded, a small one is not", /<details><summary>Diagram<\/summary>\n\n```mermaid/.test(formatDiff(d, { format: "markdown", diagrams: { main: m }, foldAt: 5 })) && !/<details>/.test(formatDiff(d, { format: "markdown", diagrams: { main: m }, foldAt: 500 })));
  check("Markdown for no change still has the marker, so an old comment can be updated", formatDiff(diffIR(before, before), "markdown") === `${DIFF_MARKER}\n### Workflow step changes\n\nNo step changes.\n`);

  const inject = formatDiff(diffIR(ir(`await charge(1);`), ir(`// @step @octocat [click](http://x) <img src=x> \`code\` **bold**\nawait charge(1);\n// cc @team\nawait ship(1);`)), "markdown");
  const outside = inject.replace(/`[^`\n]*`/g, "");
  check("a label cannot mention anyone or inject markup: labels are code spans", !/@[A-Za-z]/.test(outside) && !/<img/.test(outside) && !/\]\(/.test(outside) && /`@octocat \[click\]\(http:\/\/x\) <img src=x> 'code' \*\*bold\*\*`/.test(inject), inject);
}

section("diff: the comment size cap");
{
  const many = (n: number, body: (i: number) => string) => ({ ...before, workflows: Array.from({ length: n }, (_, i) => ir(body(i), `wf${i}`).workflows[0]!) });
  const a = many(30, () => `await charge(1); await ship(1);`);
  const b = many(30, (i) => `await charge(1); await acts.step${i}(1); await ship(1); await audit(1);`);
  const d = diffIR(a, b);
  const diagrams = Object.fromEntries(d.workflows.map((w, i) => [w.name, toDiffMermaid(a.workflows[i]!, b.workflows[i]!)]));
  const full = formatDiff(d, { format: "markdown", diagrams, maxLength: 1e9 });
  check("the default cap is under GitHub's comment limit", formatDiff(d, { format: "markdown", diagrams }).length <= 65000 && 65000 < GITHUB_COMMENT_LIMIT);
  const noPictures = formatDiff(d, { format: "markdown", diagrams: {}, maxLength: 1e9 }).length;
  const some = formatDiff(d, { format: "markdown", diagrams, maxLength: noPictures + 4000 });
  check("too long: pictures are dropped first, from the end, and every workflow keeps its words", some.length <= noPictures + 4000 && some.length < full.length && /```mermaid/.test(some) && (some.match(/^#### /gm) ?? []).length === 30 && /Diagram left out to keep this comment under GitHub's size limit/.test(some) && some.indexOf("```mermaid") < some.indexOf("Diagram left out"), [some.length, noPictures]);
  const cut = formatDiff(d, { format: "markdown", diagrams, maxLength: 3000 });
  const shown = (cut.match(/^#### /gm) ?? []).length;
  check("still too long: workflows are cut from the end and the comment says how many", cut.length <= 3000 && shown > 0 && shown < 30 && new RegExp(`_${30 - shown} more workflows changed and are not shown`).test(cut) && cut.startsWith(DIFF_MARKER) && /\*\*30 workflows changed\.\*\*/.test(cut), cut.slice(-400));
}

// ─── The command, and git ────────────────────────────────────────────────────────

/** Run the command in-process, the way the MCP server does. */
async function cli(args: string[], cwd: string, network = false): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  try {
    const code = await runDiff(args, { out: (t) => { out += t; }, err: (t) => { err += t; }, cwd, ...(network ? { network: true } : {}) });
    return { code, out, err };
  } catch (e) {
    return { code: e instanceof UsageError ? 2 : 99, out, err: e instanceof Error ? e.message : String(e) };
  }
}

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "workflow-steps-diff-")));
const fixtures = join(here, "fixtures/diff");
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

section("diff: two directories, two files, two step graphs");
{
  const dirs = await cli(["--before", "test/fixtures/diff/before", "--after", "test/fixtures/diff/after", "--no-replay-note"], pkg);
  const want = `order  (order.ts)
  + Added activity "Check fraud" at the start.
  - Removed helper "Bill" (was after "Total over 1000?"), with its 1 step: "Write invoice".
  + Added signal handler "cancel".
  ~ Changed wait "Wait for approve": the timeout is now 3 days (was 1 day).
  ~ Changed timer "Wait 1 hour": the duration is now 10 minutes (was 1 hour).

1 workflow changed.
`;
  check("--before and --after compare two directories, helpers in other files included", dirs.code === 0 && dirs.out === want, dirs.out || dirs.err);
  const files = await cli(["--before", "test/fixtures/diff/before/order.ts", "--after", "test/fixtures/diff/after/order.ts", "--no-replay-note"], pkg);
  check("and two files", files.out === want, files.out || files.err);

  writeFileSync(join(tmp, "a.json"), toJSON(before));
  writeFileSync(join(tmp, "b.json"), toJSON(after));
  const irs = await cli(["a.json", "b.json", "--exit-code"], tmp);
  check("two step graph files, and --exit-code is 1 on a difference", irs.code === 1 && /\+ Added branch "Gift set\?"/.test(irs.out), irs.out || irs.err);
  check("--exit-code is 0 when nothing changed", (await cli(["a.json", "a.json", "--exit-code"], tmp)).code === 0);
  const asJson = await cli(["a.json", "b.json", "--json"], tmp);
  const parsed = JSON.parse(asJson.out) as { ok: boolean; same: boolean; before: { path: string }; workflows: unknown[] };
  check("--json is one document: ok, what was compared, and the diff", parsed.ok === true && parsed.same === false && parsed.before.path === "a.json" && parsed.workflows.length === 1 && asJson.err === "", asJson.out.slice(0, 300));
  const picture = await cli(["a.json", "b.json", "--format", "mermaid", "--direction", "LR"], tmp);
  check("--format mermaid is the picture only", /^%% workflow: main\nflowchart LR\n/.test(picture.out) && lintDiffMermaid(picture.out.replace(/^%%.*\n/, "")).length === 0, picture.out.slice(0, 200));
  check("--format mermaid prints nothing when nothing changed", (await cli(["a.json", "a.json", "--format", "mermaid"], tmp)).out === "");
  check("--no-diagram leaves the pictures out of the Markdown", !/```mermaid/.test((await cli(["a.json", "b.json", "--format", "markdown", "--no-diagram"], tmp)).out) && /```mermaid/.test((await cli(["a.json", "b.json", "--format", "markdown"], tmp)).out));
  check("--workflow keeps only that workflow", (await cli(["a.json", "b.json", "--workflow", "nope"], tmp)).out === "No step changes.\n");

  const bad = [
    await cli(["a.json"], tmp), await cli(["a.json", "nope.json"], tmp), await cli(["a.json", "b.json", "--bogus"], tmp),
    await cli(["--before", "x"], tmp), await cli(["a.json", "b.json", "--format", "html"], tmp), await cli(["a.json", "b.json", "--head", "x"], tmp),
  ];
  check("bad usage is exit 2 with one sentence and an empty stdout", bad.every((r) => r.code === 2 && r.out === "" && r.err.length > 0 && !r.err.includes("\n    at ")), bad);
  writeFileSync(join(tmp, "notir.json"), "{}");
  check("a JSON file that is not a step graph is refused", /not a step graph/.test((await cli(["notir.json", "a.json"], tmp)).err));
  const failJson = await cli(["a.json", "nope.json", "--json"], tmp);
  check("a failure with --json prints { ok: false, error } on stdout and exits 2", failJson.code === 2 && same(Object.keys(JSON.parse(failJson.out)), ["ok", "error"]) && JSON.parse(failJson.out).ok === false, failJson);
}

section("diff: two commits, read from git objects");
const repo = join(tmp, "repo");
{
  mkdirSync(join(repo, "packages/app/src"), { recursive: true });
  cpSync(join(fixtures, "before"), join(repo, "packages/app/src"), { recursive: true });
  writeFileSync(join(repo, "packages/app/src/notes.test.ts"), "export async function ignored() {}\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "-b", "feature");
  cpSync(join(fixtures, "after"), join(repo, "packages/app/src"), { recursive: true });
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "change");

  const refs = await cli(["--base", "main", "--head", "feature", "packages/app/src", "--no-replay-note"], repo);
  check("--base and --head compare two commits; paths are from the top of the repository", refs.code === 0 && /^order {2}\(packages\/app\/src\/order\.ts\)\n {2}\+ Added activity "Check fraud" at the start\./.test(refs.out) && /- Removed helper "Bill"/.test(refs.out), refs.out || refs.err);
  check("a helper in another file is read at the same commit as the workflow", /with its 1 step: "Write invoice"/.test(refs.out), refs.out);
  check("the same from a subdirectory, with a relative path", (await cli(["--base", "main", "--head", "feature", "src", "--no-replay-note"], join(repo, "packages/app"))).out === refs.out);
  check("no --head means the working tree", (await cli(["--base", "main", "packages/app/src", "--no-replay-note"], repo)).out === refs.out);
  check("no path means the whole repository", (await cli(["--base", "main", "--no-replay-note"], repo)).out === refs.out);
  check("a commit hash works as a ref, and a commit compared with itself is no change", (await cli(["--base", base, "--head", "main"], repo)).out === "No step changes.\n");

  writeFileSync(join(repo, "packages/app/src/order.ts"), readFileSync(join(repo, "packages/app/src/order.ts"), "utf8").replace("await shipOrder(input.id);", "await shipOrder(input.id);\n  await emailCustomer(input.id);"));
  const dirty = await cli(["--base", "feature", "packages/app/src", "--json"], repo);
  const dj = JSON.parse(dirty.out) as { before: { ref: string; commit: string }; after: { worktree: boolean }; workflows: Array<{ changes: Change[] }> };
  check("uncommitted edits are part of the working tree side", dj.after.worktree === true && dj.before.ref === "feature" && /^[0-9a-f]{40}$/.test(dj.before.commit) && dj.workflows[0]!.changes[0]!.text === 'Added activity "Email customer" after "Ship order".', dirty.out.slice(0, 400));
  check("nothing was checked out, staged or written: git status shows only that edit", git(repo, "status", "--porcelain") === "M packages/app/src/order.ts" && git(repo, "rev-parse", "--abbrev-ref", "HEAD") === "feature" && git(repo, "worktree", "list").split("\n").length === 1, git(repo, "status", "--porcelain"));
  git(repo, "checkout", "-q", "--", ".");

  const md = await cli(["--base", "main", "--head", "feature", "packages/app/src", "--format", "markdown"], repo);
  const byHash = await cli(["--base", base.slice(0, 7), "--head", "feature", "packages/app/src", "--format", "markdown"], repo);
  check("a ref that is already the commit hash is printed once", byHash.out.includes(`Compared \`${base.slice(0, 7)}\` with \`feature\` (`), byHash.out.slice(0, 200));
  check("the Markdown says which commits were compared", new RegExp(`Compared \`main\` \\(\`${base.slice(0, 7)}\`\\) with \`feature\` \\(\`[0-9a-f]{7}\`\\)\\.`).test(md.out), md.out.slice(0, 300));

  // A file that is new, a file that is gone, a file that moved.
  git(repo, "checkout", "-q", "-b", "moved", "main");
  mkdirSync(join(repo, "packages/app/src/flows"));
  git(repo, "mv", "packages/app/src/order.ts", "packages/app/src/flows/order.ts");
  writeFileSync(join(repo, "packages/app/src/flows/order.ts"), readFileSync(join(repo, "packages/app/src/flows/order.ts"), "utf8").replace(/"\.\/(lib\/billing|activities)"/g, '"../$1"'));
  writeFileSync(join(repo, "packages/app/src/extra.ts"), `import { proxyActivities } from "@temporalio/workflow";\nconst { ping } = proxyActivities<any>({ startToCloseTimeout: "1 minute" });\nexport async function extra() { await ping(); }\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "move and add");
  const moved = await cli(["--base", "main", "--head", "moved", "packages/app/src", "--json"], repo);
  const mj = JSON.parse(moved.out) as IRDiff;
  check("a workflow whose file moved keeps its ids and is not a change; a new file is a new workflow", same(mj.workflows.map((w) => `${w.name}:${w.status}`), ["extra:added"]) && mj.summary.unchanged === 2, mj);
  const newPath = await cli(["--base", "main", "--head", "moved", "packages/app/src/extra.ts"], repo);
  check("a path that did not exist at the base is all new", newPath.code === 0 && /extra {2}\(packages\/app\/src\/extra\.ts\)\n {2}New workflow, 1 step\./.test(newPath.out), newPath.out || newPath.err);
  const gonePath = await cli(["--base", "main", "--head", "moved", "packages/app/src/order.ts"], repo);
  check("a path that is gone at the head: its workflows are removed", gonePath.code === 0 && /order {2}\(packages\/app\/src\/order\.ts\)\n {2}Workflow removed\. It had \d+ steps\./.test(gonePath.out) && /2 removed\./.test(gonePath.out), gonePath.out || gonePath.err);
  const nowhere = await cli(["--base", "main", "--head", "moved", "packages/nope"], repo);
  check("a path on neither side is exit 2", nowhere.code === 2 && /no such file or directory in main or in moved: packages\/nope/.test(nowhere.err), nowhere);

  // tsconfig paths, read from each commit.
  git(repo, "checkout", "-q", "-b", "alias", "main");
  writeFileSync(join(repo, "packages/app/tsconfig.json"), JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["src/lib/*"] } } }));
  writeFileSync(join(repo, "packages/app/src/order.ts"), readFileSync(join(repo, "packages/app/src/order.ts"), "utf8").replace('"./lib/billing"', '"@lib/billing"'));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "alias");
  const withProject = await cli(["--base", "main", "--head", "alias", "packages/app/src", "--project", "packages/app/tsconfig.json"], repo);
  const withoutProject = await cli(["--base", "main", "--head", "alias", "packages/app/src"], repo);
  check("--project is read from each commit, so an alias introduced by the head resolves there", withProject.out === "No step changes.\n" && withoutProject.out !== "No step changes.\n", [withProject, withoutProject.out]);

  git(repo, "checkout", "-q", "-b", "side", "main");
  writeFileSync(join(repo, "README.md"), "side\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "side");
  git(repo, "checkout", "-q", "feature");
  // main moved on after the branch point: a plain diff against it would show its changes backwards.
  git(repo, "checkout", "-q", "main");
  writeFileSync(join(repo, "packages/app/src/order.ts"), readFileSync(join(repo, "packages/app/src/order.ts"), "utf8").replace("await shipOrder(input.id);", "await shipOrder(input.id);\n  await releaseStock(input.id);"));
  git(repo, "commit", "-q", "-am", "main moves on");
  git(repo, "checkout", "-q", "feature");
  const tip = await cli(["--base", "main", "--head", "feature", "packages/app/src"], repo);
  const fromBranchPoint = await cli(["--base", "main", "--head", "feature", "packages/app/src", "--merge-base", "--no-replay-note"], repo);
  check("--merge-base compares from where the branch left the base", /Removed activity "Release stock"/.test(tip.out) && fromBranchPoint.out === refs.out, [tip.out, fromBranchPoint.out]);

  const api = analyseRef({ cwd: repo, ref: base, paths: ["packages/app/src", "packages/nope"] });
  check("analyseRef: the same analysis from the library, with missing paths listed", same(api.ir.workflows.map((w) => w.name), ["order", "refund"]) && api.commit === base && same(api.missing, ["packages/nope"]) && api.ir.workflows[0]!.loc.file === "packages/app/src/order.ts", api.ir.workflows.map((w) => w.loc));
}

section("diff: git errors are exit 2 with a sentence");
{
  const none = join(tmp, "not-a-repo");
  mkdirSync(none);
  // A parent of the temp directory must not be a repository, or git would find it.
  const outside = await cli(["--base", "main", "."], none);
  check("not a git repository", outside.code === 2 && /^not a git repository: .*not-a-repo\. --base and --head read commits from the repository that holds this directory; to compare two directories outside git use --before and --after\.$/.test(outside.err), outside);
  const fromOutside = await cli(["--base", "main", "--head", "feature", join(repo, "packages/app/src"), "--no-replay-note"], none);
  const inside = await cli(["--base", "main", "--head", "feature", "packages/app/src", "--no-replay-note"], repo);
  check("outside a repository, the repository that holds the first path is used", fromOutside.code === 0 && fromOutside.out === inside.out && /Added activity "Check fraud"/.test(inside.out), fromOutside);
  const neither = await cli(["--base", "main", join(tmp, "nowhere/src")], none);
  check("and when that path is in no repository either, the error names both directories", neither.code === 2 && /^not a git repository: .*not-a-repo, and .* \(from the first path\) is not inside one either\./.test(neither.err), neither);
  const unknown = await cli(["--base", "no-such-branch", "."], repo);
  check("an unknown ref", unknown.code === 2 && unknown.err === 'unknown git ref "no-such-branch": it does not name a commit in this repository.', unknown);
  const dash = await cli(["--base=--output=/tmp/x", "."], repo);
  check("a ref that looks like an option is refused, not passed to git", dash.code === 2 && /not a git ref/.test(dash.err), dash);
  let threw: unknown;
  try { analyseRef({ cwd: none, ref: "main", paths: ["."] }); } catch (e) { threw = e; }
  check("the library throws GitError", threw instanceof GitError);

  // What CI has: a clone with one commit and no base.
  const shallow = join(tmp, "shallow");
  git(tmp, "clone", "-q", "--depth=1", "--branch", "feature", `file://${repo}`, shallow);
  const mainSha = git(repo, "rev-parse", "main");
  const missing = await cli(["--base", mainSha, "packages/app/src"], shallow);
  check("a shallow clone without the base says exactly what to fetch", missing.code === 2 && missing.err.includes(`This is a shallow clone, so the commit may simply not be fetched. Run: git fetch --no-tags --depth=1 origin ${mainSha}.`) && /fetch-depth: 0/.test(missing.err), missing);
  const byName = await cli(["--base", "origin/main", "packages/app/src"], shallow);
  check("and for a branch name, the refspec", byName.err.includes("git fetch --no-tags --depth=1 origin +refs/heads/main:refs/remotes/origin/main"), byName);
  git(shallow, "fetch", "-q", "--no-tags", "--depth=1", "origin", mainSha);
  const fetched = await cli(["--base", mainSha, "packages/app/src"], shallow);
  check("after that fetch the diff runs", fetched.code === 0 && /Added activity "Check fraud"/.test(fetched.out), fetched);
  const noAncestor = await cli(["--base", mainSha, "--merge-base", "packages/app/src"], shallow);
  check("--merge-base in a shallow clone says to fetch the history", noAncestor.code === 2 && /git fetch --unshallow/.test(noAncestor.err), noAncestor);
}

section("diff: a partial clone, where old file contents are not downloaded");
{
  // The source must agree to filtered fetches and to fetches by object id. Set on the temp repository only.
  git(repo, "config", "uploadpack.allowFilter", "true");
  git(repo, "config", "uploadpack.allowAnySHA1InWant", "true");
  const clone = (name: string) => { git(tmp, "clone", "-q", "--filter=blob:none", "--branch", "feature", `file://${repo}`, join(tmp, name)); return join(tmp, name); };
  const args = ["--base", "origin/main", "packages/app/src", "--no-replay-note"];
  const want = (await cli(["--base", "main", "--head", "feature", "packages/app/src", "--no-replay-note"], repo)).out;

  const partial = clone("partial");
  const missingBefore = git(partial, "rev-list", "--objects", "--missing=print", "origin/main").split("\n").filter((l) => l.startsWith("?")).length;
  const offline = await cli(args, partial);
  check("it is one: the base commit's files are not there", missingBefore > 0, missingBefore);
  check("without leave to fetch (the MCP server, the library default): exit 2, why, and the command to run", offline.code === 2 && /^cannot read the contents of (\d+ files \(packages\/app\/src\/\S+ and others\)|packages\/app\/src\/\S+) at origin\/main: this is a partial clone \(made with --filter\), so old file contents stay on the remote "origin" until they are asked for, and fetching is turned off here\. Download them first, then run this again: git -C ".+\/partial" archive --format=tar --output=\/dev\/null [0-9a-f]{40}$/.test(offline.err), offline);
  const told = /run this again: (git -C "(.+)" (archive .+))$/.exec(offline.err);
  const followed = spawnSync("git", ["-C", told?.[2] ?? "", ...(told?.[3] ?? "").split(" ")], { encoding: "utf8" });
  check("the command it prints works, and then the diff runs without fetching", followed.status === 0 && (await cli(args, partial)).out === want, [followed.stderr, (await cli(args, partial)).err]);

  const partial2 = clone("partial2");
  const online = await cli(args, partial2, true);
  check("the command line may fetch: the same diff as in a full clone", online.code === 0 && online.out === want && want.length > 0, online);
  const left = git(partial2, "rev-list", "--objects", "--missing=print", "origin/main").split("\n").filter((l) => l.startsWith("?")).length;
  check("it fetched only the files it read, in one go, and changed nothing else", left > 0 && left < missingBefore && git(partial2, "status", "--porcelain") === "" && git(partial2, "rev-parse", "--is-shallow-repository") === "false", [left, missingBefore]);

  const real = spawnSync(process.execPath, [...process.execArgv, join(pkg, "src/cli.ts"), "diff", ...args], { cwd: clone("partial4"), encoding: "utf8" });
  check("the real command, as a person runs it, fetches and prints the diff", real.status === 0 && real.stdout === want, real.stderr);

  const partial3 = clone("partial3");
  git(partial3, "remote", "set-url", "origin", `file://${join(tmp, "gone")}`);
  const unreachable = await cli(args, partial3, true);
  check("a remote that cannot be reached: exit 2 with the reason", unreachable.code === 2 && /this is a partial clone .* and fetching them failed \(.+\)\. Check that "origin" can be reached, then run this again\.$/.test(unreachable.err), unreachable);
}

// ─── The GitHub Action ───────────────────────────────────────────────────────────

section("action.yml: the shell, run here against a fake gh");
{
  const yml = readFileSync(join(pkg, "action.yml"), "utf8");
  // The `run: |` blocks, by indentation. No YAML parser: the file is ours and this is all it needs.
  const scripts = [...yml.matchAll(/^( +)run: \|\n((?:\1 {2}.*\n|\n)+)/gm)].map((m) => m[2]!.split("\n").map((l) => l.slice(m[1]!.length + 2)).join("\n"));
  const [setup, diffStep, checkStep] = scripts;
  check("three steps: set up, diff, check", scripts.length === 3 && /npm ci/.test(setup ?? "") && /gh api/.test(diffStep ?? "") && /--check/.test(checkStep ?? ""), scripts.length);
  check("no expression is pasted into a script: inputs and event data arrive through env", scripts.every((s) => !s.includes("${{")) && (yml.match(/\$\{\{/g) ?? []).length === (yml.match(/^ {8}\w+: \$\{\{ [\w.]+ \}\}$/gm) ?? []).length, yml.match(/.*\$\{\{.*/g));
  check("the example workflows use the placeholder slug and ask for the permission", ["workflow-diff.yml", "workflow-steps.yml"].every((f) => { const t = readFileSync(join(pkg, "examples/github", f), "utf8"); return /uses: Qrutz\/workflow-steps@v0/.test(t) && /pull-requests: write/.test(t); }));

  // A runner, as far as these scripts can tell: RUNNER_TEMP, a summary file, and gh on the PATH.
  const runner = join(tmp, "runner");
  const bin = join(runner, "bin");
  mkdirSync(bin, { recursive: true });
  const tsx = join(pkg, "node_modules/.bin/tsx");
  writeFileSync(join(runner, "workflow-steps"), `#!/usr/bin/env bash\nexec "${tsx}" "${join(pkg, "src/cli.ts")}" "$@"\n`);
  // The fake gh: logs each call and its stdin, lists the comments in comments.json, fails when told to.
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
echo "gh $*" >> "$FAKE_GH/calls.log"
if [ -n "\${FAKE_GH_FAIL:-}" ]; then echo "HTTP 403: Resource not accessible by integration" >&2; exit 1; fi
case "$*" in
  *"-X PATCH"*|*"-X POST"*) cat > "$FAKE_GH/body.json" ;;
  *) jq -r '.[] | select(.user.login == "github-actions[bot]" and (.body | startswith("<!-- workflow-steps-diff -->"))) | .id' "$FAKE_GH/comments.json" ;;
esac
`);
  for (const f of [join(runner, "workflow-steps"), join(bin, "gh")]) chmodSync(f, 0o755);
  const hasJq = spawnSync("jq", ["--version"]).status === 0;

  // A fake pull request: `origin` has main and feature, the runner has a shallow clone of feature.
  const work = join(tmp, "pr");
  git(tmp, "clone", "-q", "--depth=1", "--branch", "feature", `file://${repo}`, work);
  const baseSha = git(repo, "merge-base", "main", "feature");
  const run = (script: string, env: Record<string, string>, comments: unknown[] = []) => {
    rmSync(join(runner, "calls.log"), { force: true });
    rmSync(join(runner, "body.json"), { force: true });
    rmSync(join(runner, "summary.md"), { force: true });
    writeFileSync(join(runner, "comments.json"), JSON.stringify(comments));
    const r = spawnSync("bash", ["-c", script], {
      cwd: work, encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME ?? "", RUNNER_TEMP: runner, FAKE_GH: runner, GITHUB_STEP_SUMMARY: join(runner, "summary.md"), GITHUB_REPOSITORY: "acme/shop", WS_PATHS: "packages/app/src", WS_PROJECT: "", WS_CONFIG: "", WS_COMMENT: "true", WS_BASE_SHA: baseSha, WS_PR: "7", WS_HEAD_REPO: "acme/shop", ...env },
    });
    const read = (f: string) => { try { return readFileSync(join(runner, f), "utf8"); } catch { return ""; } };
    return { code: r.status, out: r.stdout + r.stderr, calls: read("calls.log").trim().split("\n").filter(Boolean), body: read("body.json"), summary: read("summary.md") };
  };

  if (!hasJq) check("jq is installed (the action and this test use it; GitHub runners have it)", false);
  else {
    const first = run(diffStep!, {});
    const posted = first.body ? (JSON.parse(first.body) as { body: string }).body : "";
    check("first run: fetches the base commit into the shallow clone, then posts one comment", first.code === 0 && first.calls.length === 2 && /^gh api repos\/acme\/shop\/issues\/7\/comments --paginate/.test(first.calls[0]!) && first.calls[1] === "gh api -X POST repos/acme/shop/issues/7/comments --input -" && posted.startsWith(DIFF_MARKER) && /Added activity `Check fraud`/.test(posted), first);
    check("the same Markdown goes to the job summary", first.summary === posted && posted.length > 0);
    const mine = { id: 42, user: { login: "github-actions[bot]" }, body: `${DIFF_MARKER}\nold` };
    const again = run(diffStep!, {}, [{ id: 1, user: { login: "someone" }, body: `${DIFF_MARKER}\nnot ours` }, mine]);
    check("next run: updates its own comment, found by the marker, and not somebody else's", again.code === 0 && again.calls[1] === "gh api -X PATCH repos/acme/shop/issues/comments/42 --input -" && again.calls.length === 2, again.calls);
    const nothing = run(diffStep!, { WS_PATHS: "packages/app/src/notes.test.ts" });
    check("nothing changed and no comment yet: no comment is posted", nothing.code === 0 && nothing.calls.length === 1 && /No step changes/.test(nothing.summary), nothing);
    const cleared = run(diffStep!, { WS_PATHS: "packages/app/src/notes.test.ts" }, [mine]);
    check("nothing changed any more: the old comment is updated to say so", cleared.code === 0 && cleared.calls[1] === "gh api -X PATCH repos/acme/shop/issues/comments/42 --input -" && /No step changes/.test(cleared.body), cleared);
    const fork = run(diffStep!, { WS_HEAD_REPO: "stranger/shop" });
    check("a pull request from a fork: no gh call, a notice, the summary, exit 0", fork.code === 0 && fork.calls.length === 0 && /::notice::.*fork/.test(fork.out) && fork.summary.startsWith(DIFF_MARKER), fork);
    const denied = run(diffStep!, { FAKE_GH_FAIL: "1" });
    check("a token that cannot comment: a warning that names the permission, exit 0", denied.code === 0 && /::warning::.*pull-requests: write/.test(denied.out) && denied.summary.startsWith(DIFF_MARKER), denied);
    const off = run(diffStep!, { WS_COMMENT: "false" });
    check("comment: false writes the summary only", off.code === 0 && off.calls.length === 0 && off.summary.startsWith(DIFF_MARKER), off);
    const push = run(diffStep!, { WS_BASE_SHA: "" });
    check("not a pull request: skipped with a notice", push.code === 0 && /::notice::.*pull_request events only/.test(push.out) && push.calls.length === 0 && push.summary === "", push);
    const broken = run(diffStep!, { WS_PATHS: "no/such/dir" });
    check("a diff that fails fails the job, and nothing is posted", broken.code === 2 && broken.calls.length === 0 && broken.summary === "", broken);
    const hostile = run(diffStep!, { WS_PATHS: 'packages/app/src\n$(touch pwned) `touch pwned2` ; touch pwned3 *' });
    check("paths are words, never shell: a hostile value is only a missing path", hostile.code === 2 && spawnSync("ls", [work], { encoding: "utf8" }).stdout.split("\n").every((f) => !f.startsWith("pwned")), hostile.out);
  }

  const badMode = spawnSync("bash", ["-c", setup!], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", RUNNER_TEMP: runner, WS_MODE: "everything", WS_VERSION: "", WS_ACTION_PATH: pkg } });
  check("an unknown mode is an error", badMode.status === 2 && /::error::.*mode must be check, diff or both/.test(badMode.stdout));
  const badVersion = spawnSync("bash", ["-c", setup!], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", RUNNER_TEMP: join(tmp), WS_MODE: "diff", WS_VERSION: "1.0.0; rm -rf /", WS_ACTION_PATH: pkg } });
  check("a version that is not a version is refused", badVersion.status === 2 && /::error::.*version must be/.test(badVersion.stdout));
  const pinned = spawnSync("bash", ["-c", setup!], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", RUNNER_TEMP: join(tmp), WS_MODE: "diff", WS_VERSION: "0.1.0", WS_ACTION_PATH: pkg } });
  check("a version writes a wrapper that runs that version with npx", pinned.status === 0 && readFileSync(join(tmp, "workflow-steps"), "utf8") === '#!/usr/bin/env bash\nexec npx --yes workflow-steps@0.1.0 "$@"\n', pinned.stderr);
  const noOut = spawnSync("bash", ["-c", checkStep!], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", RUNNER_TEMP: runner, WS_PATHS: "src", WS_OUT: "", WS_PROJECT: "", WS_CONFIG: "" } });
  // The check step for real: diagrams written into the clone, checked, then made stale.
  const checkEnv = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", RUNNER_TEMP: runner, WS_PATHS: "packages/app/src", WS_OUT: "docs/workflows", WS_PROJECT: "", WS_CONFIG: "" };
  const wrote = spawnSync(join(runner, "workflow-steps"), ["packages/app/src", "--out", "docs/workflows"], { cwd: work, encoding: "utf8" });
  const fresh = spawnSync("bash", ["-c", checkStep!], { cwd: work, encoding: "utf8", env: checkEnv });
  writeFileSync(join(work, "packages/app/src/order.ts"), readFileSync(join(work, "packages/app/src/order.ts"), "utf8").replace("await shipOrder(input.id);", "await shipOrder(input.id);\n  await releaseStock(input.id);"));
  const stale = spawnSync("bash", ["-c", checkStep!], { cwd: work, encoding: "utf8", env: checkEnv });
  check("the check step passes on fresh diagrams and fails the job when the code moved on", wrote.status === 0 && fresh.status === 0 && stale.status === 1, [wrote.stderr, fresh.stderr, stale.stderr]);
  check("check without out is an error that says what is missing", noOut.status === 2 && /::error::.*needs the 'out' input/.test(noOut.stdout));
}

rmSync(tmp, { recursive: true, force: true });
done();
