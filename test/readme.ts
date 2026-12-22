// The documents a stranger and an agent read first: README.md, AGENTS.md, llms.txt, docs/.
// Offline. Needs git on the PATH.
//
//   tsx test/readme.ts             check
//   tsx test/readme.ts --update    rewrite the generated blocks and the generated files
//
// What "generated" means. A block in a Markdown file that sits between
//
//   <!-- generated: workflow-steps src/workflows | in=main -->
//   ```mermaid
//   ...
//   ```
//   <!-- /generated -->
//
// is the real output of that command, and this test fails when it no longer is. The
// command runs in a "stage": a temporary copy of the example project.
//
//   in=main   examples/money-transfer, committed to a git repository on the branch main
//   in=pr     the same repository with examples/money-transfer-pr copied over it, uncommitted
//
// Options after the bar: stream=stdout|stderr (default stdout), exit=<code> (default 0),
// head=<n> (the first n lines, then a line "..."). The other form copies from a file:
//
//   <!-- generated: file examples/money-transfer/src/workflows/money-transfer.ts | from="export async function" -->
//
// The pictures in docs/assets are rendered from the .mmd files next to them by
// scripts/render-readme.ts. This test cannot render, so it checks the hash that script
// recorded in docs/assets/rendered.json.

import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { check, done, note, section } from "./harness.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..");
const update = process.argv.includes("--update");
const read = (rel: string) => readFileSync(join(pkg, rel), "utf8");
const manifest = JSON.parse(read("package.json")) as { files: string[] };

// ─── Stages ──────────────────────────────────────────────────────────────────────

const EXAMPLE = "examples/money-transfer";
const EXAMPLE_PR = "examples/money-transfer-pr";
const tmp = mkdtempSync(join(tmpdir(), "workflow-steps-readme-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

// Fixed author and dates, so the commit id in the output is the same on every machine.
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "example", GIT_AUTHOR_EMAIL: "example@example.invalid", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "example", GIT_COMMITTER_EMAIL: "example@example.invalid", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
};
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8", env: GIT_ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr || r.stdout || r.error?.message}`);
};

const stages = new Map<string, string>();
let stageCount = 0;
function stage(name: string): string {
  const have = stages.get(name);
  if (have) return have;
  if (name !== "main" && name !== "pr") throw new Error(`unknown stage "${name}" (main or pr)`);
  const dir = join(tmp, `${name}-${++stageCount}`);
  cpSync(join(pkg, EXAMPLE), dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main", ".");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "The example on main");
  if (name === "pr") cpSync(join(pkg, EXAMPLE_PR, "src"), join(dir, "src"), { recursive: true });
  stages.set(name, dir);
  return dir;
}

// ─── Running the tool ────────────────────────────────────────────────────────────

interface Run { stdout: string; stderr: string; status: number }
const runs = new Map<string, Run>();
function cli(args: string[], cwd: string): Run {
  const key = `${cwd}\0${args.join("\0")}`;
  let r = runs.get(key);
  if (!r) {
    const p = spawnSync(process.execPath, [...process.execArgv, join(pkg, "src/cli.ts"), ...args], { cwd, encoding: "utf8" });
    r = { stdout: p.stdout ?? "", stderr: p.stderr ?? "", status: p.status ?? -1 };
    runs.set(key, r);
  }
  return r;
}

/** Split a command the way a shell would, for the few forms the documents use. */
function words(command: string): string[] {
  const out: string[] = [];
  for (const m of command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3]!);
  return out;
}

function options(text: string): Record<string, string> {
  const o: Record<string, string> = {};
  for (const m of text.matchAll(/([a-z]+)=(?:"([^"]*)"|(\S+))/g)) o[m[1]!] = m[2] ?? m[3]!;
  return o;
}

/** What a generated block should hold, or an error sentence. */
function produce(spec: string): { text: string } | { error: string } {
  const bar = spec.indexOf(" | ");
  const command = (bar < 0 ? spec : spec.slice(0, bar)).trim();
  const opt = options(bar < 0 ? "" : spec.slice(bar + 3));
  let text: string;
  if (command.startsWith("file ")) {
    const rel = command.slice(5).trim();
    if (!existsSync(join(pkg, rel))) return { error: `no such file: ${rel}` };
    text = read(rel);
    if (opt.from !== undefined) {
      const at = text.indexOf(opt.from);
      if (at < 0) return { error: `"${opt.from}" is not in ${rel}` };
      text = text.slice(at);
    }
  } else {
    const argv = words(command);
    if (argv[0] === "npx") argv.shift();
    if (argv[0] !== "workflow-steps") return { error: `a generated command starts with "workflow-steps" or "file": ${command}` };
    const r = cli(argv.slice(1), stage(opt.in ?? "main"));
    const want = Number(opt.exit ?? "0");
    if (r.status !== want) return { error: `"${command}" exited ${r.status}, the document says ${want}\n${r.stderr}` };
    text = opt.stream === "stderr" ? r.stderr : r.stdout;
  }
  text = text.replace(/\s+$/, "");
  if (opt.head !== undefined) {
    const lines = text.split("\n");
    const n = Number(opt.head);
    if (lines.length > n) text = [...lines.slice(0, n), "..."].join("\n");
  }
  return { text };
}

// ─── Generated blocks ────────────────────────────────────────────────────────────

const BLOCK = /(<!-- generated: (.*?) -->\n)(`{3,})([\w-]*)\n([\s\S]*?)\n?\3\n(<!-- \/generated -->)/g;

function generatedBlocks(rel: string): void {
  const before = read(rel);
  let count = 0;
  const after = before.replace(BLOCK, (whole, open: string, spec: string, _fence: string, lang: string, body: string, close: string) => {
    count++;
    const made = produce(spec);
    if ("error" in made) { check(`${rel}: ${spec}`, false, made.error); return whole; }
    if (!update) check(`${rel}: the block is the output of: ${spec}`, body === made.text, firstDiff(body, made.text));
    const fence = made.text.includes("```") ? "````" : "```";
    return `${open}${fence}${lang}\n${made.text}\n${fence}\n${close}`;
  });
  const opened = (before.match(/<!-- generated: /g) ?? []).length;
  check(`${rel}: every "generated" marker has a fenced block and a closing marker`, opened === count, `${opened} markers, ${count} well-formed blocks`);
  if (update && after !== before) { writeFileSync(join(pkg, rel), after); note(`rewrote ${rel}`); }
}

function firstDiff(a: string, b: string): string {
  const x = a.split("\n"); const y = b.split("\n");
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) return `line ${i + 1}\n  document: ${x[i] ?? "(end)"}\n  tool:     ${y[i] ?? "(end)"}\n(run: npx tsx test/readme.ts --update)`;
  return "";
}

// ─── Generated files ─────────────────────────────────────────────────────────────

/** Files that are the output of one command. The pictures are rendered from the .mmd files. */
const GENERATED_FILES: Array<{ path: string; command: string; in: string }> = [
  { path: "docs/assets/money-transfer.mmd", command: "workflow-steps src/workflows --workflow moneyTransfer", in: "main" },
  { path: "docs/assets/money-transfer-diff.mmd", command: "workflow-steps diff --base main src/workflows --format mermaid", in: "pr" },
];
const PICTURES: Array<{ image: string; source: string }> = [
  { image: "docs/assets/money-transfer.png", source: "docs/assets/money-transfer.mmd" },
  { image: "docs/assets/money-transfer-diff.png", source: "docs/assets/money-transfer-diff.mmd" },
];
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function generatedFiles(): void {
  for (const f of GENERATED_FILES) {
    const r = cli(words(f.command).slice(1), stage(f.in));
    const have = existsSync(join(pkg, f.path)) ? read(f.path) : "";
    if (update) {
      if (r.status === 0 && have !== r.stdout) { writeFileSync(join(pkg, f.path), r.stdout); note(`rewrote ${f.path}`); }
      check(`${f.path}: ${f.command}`, r.status === 0, r.stderr);
    } else {
      check(`${f.path} is the output of: ${f.command}`, r.status === 0 && have === r.stdout, r.status === 0 ? firstDiff(have, r.stdout) : r.stderr);
    }
  }

  // The example commits its own diagrams, as the README tells a user to. The tool's own
  // --check says whether they are fresh.
  if (update) {
    const w = spawnSync(process.execPath, [...process.execArgv, join(pkg, "src/cli.ts"), "src/workflows", "--out", "docs/workflows"], { cwd: join(pkg, EXAMPLE), encoding: "utf8" });
    check(`${EXAMPLE}/docs/workflows written`, w.status === 0, w.stderr);
    stages.clear();
  }
  const fresh = cli(["src/workflows", "--out", "docs/workflows", "--check"], stage("main"));
  check(`${EXAMPLE}/docs/workflows passes --check`, fresh.status === 0, fresh.stderr);
  const stale = cli(["src/workflows", "--out", "docs/workflows", "--check"], stage("pr"));
  check(`${EXAMPLE_PR} makes those diagrams stale, so the README can show a failing check`, stale.status === 1, stale.stderr);

  const recorded = existsSync(join(pkg, "docs/assets/rendered.json")) ? (JSON.parse(read("docs/assets/rendered.json")) as Record<string, string>) : {};
  for (const p of PICTURES) {
    const ok = existsSync(join(pkg, p.image)) && existsSync(join(pkg, p.source)) && recorded[p.image] === sha(read(p.source));
    if (update && !ok) note(`${p.image} is older than ${p.source}. Render it: npx tsx scripts/render-readme.ts`);
    else check(`${p.image} was rendered from the current ${p.source}`, ok, "run: npx tsx scripts/render-readme.ts");
  }
}

// ─── The field-test line ──────────────────────────────────────────────────────────
//
// README.md holds the token {{FIELD_LINE}} until it is replaced by one sentence that links
// docs/field-test.md. While the token is there, a link to that page may point at nothing yet.
// RELEASE_CHECK=1 fails while the token is there.

const FIELD_TOKEN = "{{FIELD_LINE}}";
const FIELD_PAGE = "docs/field-test.md";
const fieldPending = read("README.md").includes(FIELD_TOKEN);
const releaseCheck = process.env.RELEASE_CHECK === "1";

// ─── Links ───────────────────────────────────────────────────────────────────────

function walk(dir: string, keep: (rel: string) => boolean, out: string[] = []): string[] {
  for (const name of readdirSync(join(pkg, dir)).sort()) {
    const rel = dir === "." ? name : `${dir}/${name}`;
    if (statSync(join(pkg, rel)).isDirectory()) walk(rel, keep, out);
    else if (keep(rel)) out.push(rel);
  }
  return out;
}

/** True when the path is in the npm tarball. package.json, README, LICENSE are always packed. */
const ships = (rel: string) => rel === "package.json" || manifest.files.some((f) => rel === f || rel.startsWith(`${f}/`));

/** The anchor GitHub gives a heading. */
const slug = (heading: string) => heading.trim().toLowerCase().replace(/[`*_]/g, "").replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");

function anchors(rel: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const line of withoutCode(read(rel)).split("\n")) {
    const m = /^#{1,6}\s+(.*?)\s*#*$/.exec(line);
    if (!m) continue;
    const s = slug(m[1]!.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1"));
    const n = seen.get(s) ?? 0;
    seen.set(s, n + 1);
    out.add(n === 0 ? s : `${s}-${n}`);
  }
  return out;
}

/** Fenced blocks blanked, line count kept. Links and headings inside them are examples, not links. */
function withoutCode(text: string): string {
  let fence = "";
  return text.split("\n").map((line) => {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) { if (m && m[1]!.startsWith(fence)) fence = ""; return ""; }
    if (m) { fence = m[1]!; return ""; }
    return line;
  }).join("\n");
}

function links(rel: string): void {
  const text = withoutCode(read(rel)).replace(/<!--[\s\S]*?-->/g, "").replace(/`[^`\n]*`/g, "");
  const bad: string[] = [];
  let n = 0;
  const targets = [...text.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g), ...text.matchAll(/\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]!);
  for (const target of targets) {
    if (/^(https?:|mailto:)/.test(target)) continue;
    n++;
    const [path, fragment] = target.split("#") as [string, string | undefined];
    const to = path === "" ? rel : relative(pkg, resolve(pkg, dirname(rel), decodeURIComponent(path))).split(sep).join("/");
    if (to.startsWith("..")) { bad.push(`${target}: points outside the repository`); continue; }
    if (!existsSync(join(pkg, to))) {
      if (to === FIELD_PAGE && fieldPending && !releaseCheck) { note(`${rel}: ${target} does not exist yet; allowed while README.md holds ${FIELD_TOKEN}`); continue; }
      bad.push(`${target}: no such file`);
      continue;
    }
    if (ships(rel) && !ships(to)) bad.push(`${target}: ${rel} is in the npm tarball and ${to} is not`);
    if (fragment && to.endsWith(".md") && !anchors(to).has(fragment.toLowerCase())) bad.push(`${target}: ${to} has no heading with that anchor`);
  }
  check(`${rel}: ${n} relative links resolve${ships(rel) ? ", inside the npm tarball" : ""}`, bad.length === 0, bad.join("\n"));
}

// ─── Flags ───────────────────────────────────────────────────────────────────────

/** Every --flag a document passes to workflow-steps is one the tool has. */
function flags(rel: string, known: Set<string>): void {
  const bad = new Set<string>();
  for (const line of read(rel).split("\n")) {
    const spans = [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
    const texts = /^\s*(\$ |- run: |npx |workflow-steps )/.test(line) ? [line] : spans;
    for (const t of texts) {
      const at = t.search(/\bworkflow-steps\b/);
      const rest = at >= 0 ? t.slice(at) : /^--[a-z]/.test(t) ? t : "";
      for (const m of rest.matchAll(/(?<![\w-])(--[a-z][a-z-]*)/g)) if (!known.has(m[1]!)) bad.add(m[1]!);
    }
  }
  check(`${rel}: every option shown is in --help`, bad.size === 0, [...bad].join(", "));
}

// ─── Run ─────────────────────────────────────────────────────────────────────────

const markdown = [
  ...["README.md", "AGENTS.md", "llms.txt", "CHANGELOG.md"].filter((f) => existsSync(join(pkg, f))),
  ...walk("docs", (f) => f.endsWith(".md")),
  ...walk("examples", (f) => f.endsWith(".md")),
];

section("readme: generated blocks are the tool's output");
for (const rel of markdown) if (read(rel).includes("<!-- generated: ")) generatedBlocks(rel);
check("README.md has generated blocks", (read("README.md").match(BLOCK) ?? []).length >= 5);

section("readme: generated files and pictures");
generatedFiles();

section("readme: links");
for (const rel of markdown) links(rel);

section("readme: options");
{
  const help = cli(["--help"], pkg).stdout;
  const known = new Set([...help.matchAll(/(?<![\w-])(--[a-z][a-z-]*)/g)].map((m) => m[1]!));
  check("--help lists options", known.size > 15, [...known].join(" "));
  for (const rel of ["README.md", "AGENTS.md", "llms.txt"]) if (existsSync(join(pkg, rel))) flags(rel, known);
}

section("readme: open placeholders");
if (releaseCheck) check(`README.md: ${FIELD_TOKEN} has been replaced (RELEASE_CHECK=1)`, !fieldPending, `README.md still holds ${FIELD_TOKEN}`);
else if (fieldPending) note(`README.md still holds ${FIELD_TOKEN}. RELEASE_CHECK=1 fails until it is replaced`);
check(`${FIELD_TOKEN} is alone on its line`, !fieldPending || read("README.md").split("\n").some((l) => l.trim() === FIELD_TOKEN));

section("readme: style and private details");
{
  const shippedText = walk(".", (f) => ships(f) && !f.startsWith("dist/") && /\.(md|txt|ya?ml|ts|json|mmd|html|svg)$/.test(f) || f === "LICENSE" || f === "NOTICE");
  for (const rel of markdown) {
    const text = read(rel);
    const lines = text.split("\n");
    const dash = lines.findIndex((l) => l.includes("—"));
    check(`${rel}: no em dash`, dash < 0, dash < 0 ? "" : `line ${dash + 1}: ${lines[dash]}`);
    const emoji = lines.findIndex((l) => /\p{Extended_Pictographic}/u.test(l.replace(/[#*0-9©®™]/g, "")));
    check(`${rel}: no emoji`, emoji < 0, emoji < 0 ? "" : `line ${emoji + 1}: ${lines[emoji]}`);
  }
  const leaks: string[] = [];
  for (const rel of shippedText) {
    read(rel).split("\n").forEach((line, i) => { if (/\/Users\/|\/home\/[a-z]|rhetra-engine/.test(line)) leaks.push(`${rel}:${i + 1}: ${line.trim().slice(0, 120)}`); });
  }
  check(`no private path in the ${shippedText.length} text files that ship`, leaks.length === 0, leaks.join("\n"));
  const readme = read("README.md");
  check("README.md is under 300 lines", readme.split("\n").length <= 300, `${readme.split("\n").length} lines`);
  check("README.md opens with the question, then a picture, before the first heading below the title", /^# .*\n[\s\S]*?<img [^>]*src="docs\/assets\/money-transfer\.png"[\s\S]*?\n## /.test(readme));
}

done();
