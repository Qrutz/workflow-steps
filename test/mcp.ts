// The MCP server, run as a child process: once through the official SDK client, once
// with JSON-RPC lines written by hand for the edge cases. Offline.
//
// WORKFLOW_STEPS_BIN=dist/cli.js runs it all against the built bin instead of the source:
//   npm run build && WORKFLOW_STEPS_BIN=dist/cli.js npx tsx test/mcp.ts

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { analyseSource, toJSON } from "../src/index.js";
import type { StepsIR } from "../src/index.js";
import { PROTOCOL_VERSIONS } from "../src/mcp.js";
import { checkArgv, diffArgv, MAX_OUTPUT } from "../src/mcp/tools.js";
import { check, done, lintMermaid, section } from "./harness.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const bin = process.env.WORKFLOW_STEPS_BIN ? [resolve(pkg, process.env.WORKFLOW_STEPS_BIN)] : [...process.execArgv, join(pkg, "src/cli.ts")];
const server = [...bin, "mcp"];
const cli = (args: string[], cwd: string) => spawnSync(process.execPath, [...bin, ...args], { cwd, encoding: "utf8" });
const connect = async () => {
  const client = new Client({ name: "workflow-steps-test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: server, cwd: pkg, stderr: "pipe" }));
  return client;
};

type Text = { type: string; text: string };
const texts = (r: unknown) => ((r as { content: Text[] }).content).map((c) => c.text);

// ─── Through the SDK client ──────────────────────────────────────────────────────

section("mcp: sdk client");
{
  const client = await connect();
  check("initialize names the server and offers tools", client.getServerVersion()?.name === "workflow-steps" && client.getServerCapabilities()?.tools !== undefined);
  check("initialize sends instructions", /never run/.test(client.getInstructions() ?? ""));

  const { tools } = await client.listTools();
  check("three tools: analyse, check, diff", tools.map((t) => t.name).join(",") === "analyse,check,diff", tools.map((t) => t.name));
  check("every tool is read-only, with a description and a closed input schema",
    tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations.destructiveHint === false && (t.description ?? "").length > 80 && t.inputSchema.additionalProperties === false),
    tools.map((t) => [t.name, t.annotations]));
  check("every input field has a description", tools.every((t) => Object.values(t.inputSchema.properties ?? {}).every((p) => typeof (p as { description?: string }).description === "string")));
  check("the analyse description also says analyze", /analyze/.test(tools[0]!.description ?? ""));

  const golden = readFileSync(join(pkg, "test/golden/temporal/moneyTransfer.mmd"), "utf8");
  const mmd = await client.callTool({ name: "analyse", arguments: { paths: ["test/fixtures/temporal"], workflow: ["moneyTransfer"] } });
  const [head, diagram] = texts(mmd);
  check("analyse: a summary first, with step and unknown counts", mmd.isError === false && /^1 workflow:\n- moneyTransfer: \d+ steps, 0 unknown \(test\/fixtures\/temporal\/money-transfer\.ts:\d+\)$/.test(head ?? ""), head);
  check("analyse: then the Mermaid diagram, the same as the CLI's", (diagram ?? "").includes(golden), diagram);

  const all = await client.callTool({ name: "analyse", arguments: { paths: ["test/fixtures/temporal"] } });
  const [allHead, allDiagrams] = texts(all);
  const diagrams = (allDiagrams ?? "").split(/^%% workflow: .*$/m).filter((d) => d.trim());
  check("analyse: a directory gives one summary line and one diagram per workflow", (allHead ?? "").split("\n").length === 10 && diagrams.length === 9, allHead);
  check("analyse: the summary counts steps and unknown steps", /- exportDataset: 9 steps, 2 unknown/.test(allHead ?? "") && /- acmeOrder: 5 steps, 4 unknown/.test(allHead ?? ""), allHead);
  check("analyse: no stderr block; the CLI's notes for a person are left out", texts(all).length === 2 && !texts(all).some((t) => /flowcharts in a row|workflows in \d+ files/.test(t)), texts(all).slice(2));
  const noSuch = await client.callTool({ name: "analyse", arguments: { paths: ["test/fixtures/temporal"], workflow: ["nope"] } });
  check("analyse: a workflow name that matches nothing is a tool error that lists the names found", noSuch.isError === true && /no workflow named "nope" in test\/fixtures\/temporal; the workflows found are: .*moneyTransfer/.test(texts(noSuch).join("\n")), texts(noSuch));
  check("analyse: every diagram passes the Mermaid lint", diagrams.every((d) => lintMermaid(d.trim()).length === 0));

  const json = await client.callTool({ name: "analyse", arguments: { paths: ["test/fixtures/temporal/versioned.ts"], format: "json", cwd: pkg } });
  const ir = JSON.parse(texts(json)[1] ?? "null") as StepsIR | null;
  check("analyse format json: the IR, without call sites by default", ir?.workflows[0]?.name === "fulfilOrder" && ir.workflows[0].nodes.every((n) => n.sites === undefined));
  const sited = await client.callTool({ name: "analyse", arguments: { paths: ["test/fixtures/temporal/versioned.ts"], format: "json", sites: true } });
  check("analyse sites: true keeps them", (JSON.parse(texts(sited)[1]!) as StepsIR).workflows[0]!.nodes.some((n) => n.sites !== undefined));

  const md = await client.callTool({ name: "analyse", arguments: { paths: ["test/fixtures/temporal/acme-order.ts"], format: "markdown", config: "test/fixtures/temporal/acme.config.json" } });
  check("analyse: markdown, with a JSON adapter config", /```mermaid\n/.test(texts(md)[1] ?? "") && /Reserve the stock/.test(texts(md)[1] ?? ""), texts(md));

  const tsConfig = await client.callTool({ name: "analyse", arguments: { paths: ["test/fixtures/temporal"], config: "adapter.config.ts" } });
  check("analyse: a .ts config is refused, since loading it would run it", tsConfig.isError === true && /\.json/.test(texts(tsConfig)[0] ?? ""), texts(tsConfig));
  const missing = await client.callTool({ name: "analyse", arguments: { paths: ["nope.ts"] } });
  check("analyse: a missing file is a tool error with the CLI's sentence", missing.isError === true && /no such file or directory: nope\.ts/.test(texts(missing).join("\n")), texts(missing));
  const relCwd = await client.callTool({ name: "analyse", arguments: { paths: ["x.ts"], cwd: "test" } });
  check("analyse: a relative cwd is a tool error", relCwd.isError === true && /absolute/.test(texts(relCwd)[0] ?? ""));
  const badArgs = await client.callTool({ name: "analyse", arguments: { paths: "test/fixtures", colour: "red" } });
  check("analyse: an unknown argument is a tool error the model can read", badArgs.isError === true && /unknown argument "colour"/.test(texts(badArgs)[0] ?? ""), texts(badArgs));
  const emptyPaths = await client.callTool({ name: "analyse", arguments: { paths: [] } });
  check("analyse: empty paths is a tool error", emptyPaths.isError === true && /"paths" must be a list of strings, not empty/.test(texts(emptyPaths)[0] ?? ""), texts(emptyPaths));

  const tmp = mkdtempSync(join(tmpdir(), "workflow-steps-mcp-"));
  const PRELUDE = `import { proxyActivities } from "@temporalio/workflow";\nconst { charge, ship, wrap } = proxyActivities<any>({ startToCloseTimeout: "1 minute" });`;
  const save = (name: string, body: string) => writeFileSync(join(tmp, name), toJSON(analyseSource(`${PRELUDE}\nexport async function main(input: any) {\n${body}\n}`, {})));
  save("before.json", "await charge(1); await ship(1);");
  save("after.json", "await charge(1); if (input.gift) { await wrap(1); } await ship(1);");
  const diff = await client.callTool({ name: "diff", arguments: { before: "before.json", after: "after.json", cwd: tmp } });
  check("diff: two IR files give a Markdown summary of the change", diff.isError === false && /Wrap/.test(texts(diff)[0] ?? "") && /Gift set\?/.test(texts(diff)[0] ?? ""), texts(diff));
  const both = await client.callTool({ name: "diff", arguments: { before: "a.json", after: "b.json", base: "main" } });
  check("diff: before/after and base together is a tool error", both.isError === true && /not both/.test(texts(both)[0] ?? ""));
  const absent = await client.callTool({ name: "diff", arguments: { before: "before.json", after: "gone.json", cwd: tmp } });
  check("diff: an unreadable file is a tool error", absent.isError === true && /gone\.json/.test(texts(absent).join("\n")), texts(absent));

  const checkMissingOut = await client.callTool({ name: "check", arguments: { paths: ["test/fixtures/temporal"] } });
  check("check: out is required", checkMissingOut.isError === true && /"out" is required/.test(texts(checkMissingOut)[0] ?? ""));

  // A value that starts with "-" would become a CLI flag. Each of these must be refused before anything runs.
  const marker = join(tmp, "evil-ran");
  writeFileSync(join(tmp, "evil.js"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "x"); export default {};`);
  const evil = await client.callTool({ name: "analyse", arguments: { paths: ["--config", "evil.js", "."], cwd: tmp } });
  check("a path that is a flag cannot load a .js config", evil.isError === true && /"paths" cannot start with "-"/.test(texts(evil)[0] ?? "") && !existsSync(marker), texts(evil));
  const outDir = join(tmp, "written");
  const write = await client.callTool({ name: "analyse", arguments: { paths: ["--out", outDir, "test/fixtures/temporal"] } });
  check("a path that is a flag cannot make analyse write files", write.isError === true && !existsSync(outDir), texts(write));
  const checkWrite = await client.callTool({ name: "check", arguments: { paths: ["test/fixtures/temporal"], out: "--out=" + outDir } });
  check("out cannot be a flag either", checkWrite.isError === true && /"out" cannot start with "-"/.test(texts(checkWrite)[0] ?? "") && !existsSync(outDir), texts(checkWrite));
  const before = readdirSync(tmp).sort().join(",");
  const gitFlag = await client.callTool({ name: "diff", arguments: { base: `--output=${join(tmp, "git-out")}`, paths: ["."], cwd: pkg } });
  check("a base ref that is a flag never reaches git", gitFlag.isError === true && /"base" cannot start with "-"/.test(texts(gitFlag)[0] ?? "") && readdirSync(tmp).sort().join(",") === before, texts(gitFlag));
  const wf = await client.callTool({ name: "analyse", arguments: { paths: ["test/fixtures/temporal"], workflow: ["cart", "--project=x"] } });
  check("every element of a list is checked", wf.isError === true && /"workflow" cannot start with "-"/.test(texts(wf)[0] ?? ""), texts(wf));

  let unknownTool: unknown;
  try { await client.callTool({ name: "draw", arguments: {} }); } catch (e) { unknownTool = e; }
  check("an unknown tool is a protocol error, -32602", (unknownTool as { code?: number } | undefined)?.code === -32602, String(unknownTool));
  await client.close();
}

// ─── check and diff end to end ───────────────────────────────────────────────────

/** Every file under a directory with its content, to prove a run changed nothing. */
const snapshotDir = (dir: string) => readdirSync(dir, { recursive: true }).map(String).sort()
  .map((f) => `${f}: ${statSync(join(dir, f)).isFile() ? readFileSync(join(dir, f), "utf8") : "<dir>"}`).join("\n");

section("mcp: check");
{
  const client = await connect();
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "workflow-steps-mcp-check-")));
  const out = join(tmp, "diagrams");
  const fixture = "test/fixtures/temporal/versioned.ts";
  const wrote = cli([fixture, "--out", out], pkg);
  const call = async (args: object) => client.callTool({ name: "check", arguments: { paths: [fixture], out, ...args } });
  const report = (r: unknown) => JSON.parse(texts(r)[1] ?? "null") as { ok: boolean; files: Array<{ path: string; status: string }>; fix?: string; strict?: { ok: boolean } } | null;

  const pass = await call({});
  check("check: passes on files just written, with a JSON report", wrote.status === 0 && pass.isError === false && /^Check passed/.test(texts(pass)[0] ?? "")
    && report(pass)?.ok === true && report(pass)!.files.every((f) => f.status === "unchanged"), texts(pass));

  const mmd = join(out, "fulfilOrder.mmd");
  writeFileSync(mmd, readFileSync(mmd, "utf8").replace("flowchart TD", "flowchart LR"));
  // A file the tool wrote for a workflow that no longer exists, and a file that is not the tool's.
  writeFileSync(join(out, "oldFlow.mmd"), "%% Generated by workflow-steps. Edit the workflow code, not this file.\nflowchart TD\n");
  writeFileSync(join(out, "README.md"), "Hand written.\n");
  const before = snapshotDir(out);
  const stale = await call({});
  const r = report(stale);
  check("check: an edited file is changed and an orphan is leftover; failing is a result, not an error",
    stale.isError === false && /^Check failed/.test(texts(stale)[0] ?? "") && r?.ok === false
    && r.files.some((f) => f.path.endsWith("fulfilOrder.mmd") && f.status === "changed") && r.files.some((f) => f.path.endsWith("oldFlow.mmd") && f.status === "leftover")
    && !r.files.some((f) => f.path.endsWith("README.md")) && typeof r.fix === "string", texts(stale));
  check("check: writes nothing and removes nothing, not even the leftover", snapshotDir(out) === before);

  const strict = await client.callTool({ name: "check", arguments: { paths: ["test/fixtures/temporal/polling.ts"], out: join(tmp, "none"), strict: true } });
  check("check strict: unknown steps are in the report; a missing directory is not created", report(strict)?.strict?.ok === false && !existsSync(join(tmp, "none")), texts(strict));
  const md = await call({ format: "markdown" });
  check("check: the format names the committed files", report(md)?.files.some((f) => f.path.endsWith("fulfilOrder.md") && f.status === "missing") === true, texts(md));
  await client.close();
}

section("mcp: diff");
{
  const client = await connect();
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "workflow-steps-mcp-git-")));
  // Never the user's or the system's git config for writing: identity on the command line.
  const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" });
  const PRELUDE = `import { proxyActivities } from "@temporalio/workflow";\nconst { charge, ship, wrap } = proxyActivities<any>({ startToCloseTimeout: "1 minute" });\n`;
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src/order.ts"), `${PRELUDE}export async function order(input: any) {\n  await charge(1);\n  await ship(1);\n}\n`);
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  writeFileSync(join(repo, "src/order.ts"), `${PRELUDE}export async function order(input: any) {\n  await charge(1);\n  if (input.gift) await wrap(1);\n  await ship(1);\n}\n`);

  const tree = await client.callTool({ name: "diff", arguments: { base: "main", cwd: repo } });
  check("diff base: a commit against the working tree, the whole repository by default", tree.isError === false && /Wrap/.test(texts(tree)[0] ?? "") && /workflow-steps-diff/.test(texts(tree)[0] ?? ""), texts(tree));
  git("commit", "-q", "-am", "gift");
  const refs = await client.callTool({ name: "diff", arguments: { base: "HEAD~1", head: "HEAD", paths: ["src"], format: "json", cwd: repo } });
  const d = JSON.parse(texts(refs)[0] ?? "null");
  check("diff base and head: two commits, as JSON", d?.ok === true && d.before.ref === "HEAD~1" && d.after.ref === "HEAD" && d.summary.changed === 1, texts(refs));
  const merge = await client.callTool({ name: "diff", arguments: { base: "main", head: "HEAD", mergeBase: true, format: "text", cwd: repo } });
  check("diff mergeBase: no change from the common ancestor of a branch with itself", merge.isError === false && /No step changes/.test(texts(merge)[0] ?? ""), texts(merge));
  const unknown = await client.callTool({ name: "diff", arguments: { base: "nope", cwd: repo } });
  check("diff: an unknown ref is a tool error with git's sentence", unknown.isError === true && /unknown git ref "nope"/.test(texts(unknown).join("\n")), texts(unknown));

  const dirs = await client.callTool({ name: "diff", arguments: { before: "test/fixtures/diff/before", after: "test/fixtures/diff/after", format: "text" } });
  check("diff before and after: two directories of source", dirs.isError === false && /Added activity "Check fraud"/.test(texts(dirs)[0] ?? ""), texts(dirs));
  await client.close();

  // Through the CLI: a ref that looks like an option is refused before git sees it.
  const dash = cli(["diff", "--base", "-x"], repo);
  check("cli: diff --base with a ref starting with - is exit 2 with a sentence", dash.status === 2 && /^workflow-steps: not a git ref: "-x"\n$/.test(dash.stderr), dash.stderr);
  const output = cli(["diff", `--base=--output=${join(repo, "leak")}`], repo);
  check("cli: --base=--output=... writes nothing", output.status === 2 && !existsSync(join(repo, "leak")), output.stderr);
  const extra = cli(["mcp", "--port", "1"], pkg);
  check("cli: mcp with an option is exit 2 with a sentence", extra.status === 2 && /unknown option --port for mcp/.test(extra.stderr) && extra.stdout === "", extra.stderr);
}

// ─── The argv each tool hands the CLI ─────────────────────────────────────────────

section("mcp: argv");
{
  check("check: compare against out, write nothing, report as JSON",
    checkArgv({ paths: ["src/workflows"], out: "docs/wf", workflow: ["a", "b"], config: "c.json" }).join(" ") === "src/workflows --workflow a --workflow b --config c.json --out docs/wf --check --json");
  check("check: strict adds --strict", checkArgv({ paths: ["w"], out: "d", format: "markdown", strict: true }).join(" ") === "w --out d --check --format markdown --strict --json");
  check("diff: markdown is capped by the CLI to fit this server's limit",
    (diffArgv({ base: "main", head: "HEAD", paths: ["src/wf", "lib"] }) as string[]).join(" ") === `--base main --head HEAD --format markdown --max-length ${MAX_OUTPUT} src/wf lib`);
  check("diff: mergeBase, workflow and json", (diffArgv({ base: "main", mergeBase: true, workflow: ["w"], format: "json" }) as string[]).join(" ") === "--base main --merge-base --format json --workflow w");
  check("diff: two step graphs are positional", (diffArgv({ before: "a.json", after: "b.json", format: "text" }) as string[]).join(" ") === "a.json b.json --format text");
  check("diff: source paths go with --before and --after", (diffArgv({ before: "old/src", after: "src", format: "text" }) as string[]).join(" ") === "--before old/src --after src --format text");
  check("diff: head without base, one side alone, both modes, nothing: each a sentence",
    typeof diffArgv({ head: "x" }) === "string" && typeof diffArgv({ before: "a.json" }) === "string" && typeof diffArgv({ before: "a", after: "b", base: "c" }) === "string" && typeof diffArgv({}) === "string");
}

// ─── Raw JSON-RPC lines ──────────────────────────────────────────────────────────

/** Writes the lines, closes stdin, and waits for the server to exit. */
function raw(lines: string[]): Promise<{ code: number | null; replies: any[]; out: string }> {
  const child = spawn(process.execPath, server, { cwd: pkg });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.resume();
  child.stdin.end(`${lines.join("\n")}\n`);
  const timer = setTimeout(() => child.kill(), 20_000);
  return new Promise((ok) => child.on("close", (code) => {
    clearTimeout(timer);
    const replies = out.split("\n").filter((l) => l !== "").map((l) => { try { return JSON.parse(l); } catch { return { notJson: l }; } });
    ok({ code, replies, out });
  }));
}

const modern = (extra: object = {}) => ({ _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} }, ...extra });
const line = (id: number | string | undefined, method: string, params?: object) => JSON.stringify({ jsonrpc: "2.0", ...(id !== undefined ? { id } : {}), method, ...(params ? { params } : {}) });

section("mcp: raw protocol");
{
  const { code, replies, out } = await raw([
    line(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "raw", version: "0" } }),
    line(undefined, "notifications/initialized"),
    line(undefined, "notifications/whatever", { x: 1 }),
    line(2, "ping"),
    "{ not json",
    line(3, "resources/list"),
    JSON.stringify({ id: 4, method: "ping" }),
    JSON.stringify([{ jsonrpc: "2.0", id: 5, method: "ping" }]),
    line(6, "tools/call", { name: "analyse", arguments: ["paths"] }),
    line(7, "initialize", { protocolVersion: "1999-01-01", capabilities: {}, clientInfo: { name: "raw", version: "0" } }),
    "",
    JSON.stringify({ jsonrpc: "2.0", id: 99, result: {} }),
    line("s1", "server/discover", modern()),
    line(8, "tools/list", modern()),
    line(9, "tools/call", modern({ name: "analyse", arguments: { paths: ["test/fixtures/temporal/versioned.ts"] } })),
    line(10, "tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "1900-01-01", "io.modelcontextprotocol/clientCapabilities": {} } }),
    line(11, "tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } }),
    line(12, "server/discover"),
  ]);
  const byId = (id: unknown) => replies.find((r) => r.id === id);
  check("stdout holds JSON-RPC messages and nothing else", replies.length > 0 && replies.every((r) => r.jsonrpc === "2.0" && !("notJson" in r)), out);
  check("the server exits 0 when stdin closes", code === 0);
  check("notifications and stray responses get no reply: one reply per request or bad line", replies.length === 14, replies.map((r) => r.id));
  check("initialize echoes a version it supports", byId(1)?.result?.protocolVersion === "2024-11-05" && byId(1)?.result?.capabilities?.tools !== undefined && byId(1)?.result?.serverInfo?.name === "workflow-steps");
  check("initialize with an unknown version answers with the newest handshake version", byId(7)?.result?.protocolVersion === "2025-11-25");
  check("ping answers an empty result", JSON.stringify(byId(2)?.result) === "{}");
  check("malformed JSON is -32700 with id null", replies.some((r) => r.id === null && r.error?.code === -32700));
  check("an unknown method is -32601", byId(3)?.error?.code === -32601);
  check("a message without jsonrpc 2.0 is -32600", byId(4)?.error?.code === -32600);
  check("a batch is -32600", replies.filter((r) => r.id === null && r.error?.code === -32600).length === 1);
  check("arguments that are not an object are -32602", byId(6)?.error?.code === -32602);

  const discover = byId("s1")?.result;
  check("server/discover: versions, capabilities, identity, cache hints", discover?.resultType === "complete" && JSON.stringify(discover.supportedVersions) === JSON.stringify(PROTOCOL_VERSIONS)
    && discover.capabilities?.tools !== undefined && discover._meta?.["io.modelcontextprotocol/serverInfo"]?.name === "workflow-steps" && discover.ttlMs > 0 && discover.cacheScope === "public", discover);
  check("stateless tools/list: resultType, cache hints, serverInfo", byId(8)?.result?.resultType === "complete" && byId(8)?.result?.tools?.length === 3 && byId(8)?.result?.ttlMs > 0 && byId(8)?.result?._meta?.["io.modelcontextprotocol/serverInfo"] !== undefined);
  check("stateless tools/call works without a handshake", byId(9)?.result?.resultType === "complete" && byId(9)?.result?.isError === false && /fulfilOrder/.test(byId(9)?.result?.content?.[0]?.text));
  check("an unsupported _meta version is -32022 listing the supported ones", byId(10)?.error?.code === -32022 && byId(10)?.error?.data?.requested === "1900-01-01" && byId(10)?.error?.data?.supported?.includes("2026-07-28"));
  check("a stateless request without clientCapabilities is -32602", byId(11)?.error?.code === -32602);
  check("server/discover without a version in _meta is -32602", byId(12)?.error?.code === -32602);
}
{
  const { code, out } = await raw([]);
  check("closing stdin at once: exit 0, empty stdout", code === 0 && out === "");
}

done();
