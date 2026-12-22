// Regenerates everything in the README that comes from the tool, in one command:
//
//   npx tsx scripts/render-readme.ts
//
// 1. Runs `tsx test/readme.ts --update`. That rewrites every generated block in
//    README.md and AGENTS.md, docs/assets/*.mmd and the example's committed diagrams.
// 2. Renders docs/assets/*.mmd to PNG with the Mermaid command line (mmdc).
// 3. Records which .mmd each PNG came from in docs/assets/rendered.json, so that
//    `tsx test/readme.ts` can tell when a picture is out of date.
//
// Mermaid's command line is not a dependency of this package and must not become one.
// The script looks for it in this order:
//
//   MMDC=/path/to/mmdc               an mmdc you installed somewhere else
//   npx @mermaid-js/mermaid-cli      downloaded to the npm cache, run from a temporary directory
//
// mmdc drives a browser through Puppeteer. To use a browser that is already installed,
// set PUPPETEER_EXECUTABLE_PATH to it, or point MMDC_PUPPETEER_CONFIG at a Puppeteer
// config file (passed to mmdc as -p).
//
// The pictures have a white background on purpose. They then read the same on GitHub's
// light and dark themes and on npmjs.com.
//
// Image links in the README. README.md uses relative paths (docs/assets/x.png). GitHub
// resolves them. npmjs.com rewrites relative image paths to
// https://raw.githubusercontent.com/<owner>/<repo>/HEAD/<path> when package.json has a
// GitHub "repository", for Markdown images and for <img src>. So the pictures show on
// npm only after (a) OWNER in package.json "repository" is replaced with the real owner
// and (b) the repository is public with these files on its default branch. Publish to
// npm after pushing, not before. If the pictures must be pinned to a release, replace
// the two paths with https://raw.githubusercontent.com/OWNER/workflow-steps/v0.1.0/docs/assets/...

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MERMAID_CLI = "@mermaid-js/mermaid-cli@12.2.0";
const PICTURES = [
  { source: "docs/assets/money-transfer.mmd", image: "docs/assets/money-transfer.png" },
  { source: "docs/assets/money-transfer-diff.mmd", image: "docs/assets/money-transfer-diff.png" },
];

function run(command: string, args: string[], cwd: string, mayFail = false): void {
  const r = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (r.status !== 0 && !mayFail) { console.error(`render-readme: ${command} ${args.join(" ")} failed`); process.exit(1); }
}

console.log("1. Generated blocks and .mmd files");
run(process.execPath, [...process.execArgv, join(pkg, "test/readme.ts"), "--update"], pkg, true); // step 3 is the verdict

console.log("\n2. Pictures");
const scratch = mkdtempSync(join(tmpdir(), "workflow-steps-render-"));
const recorded: Record<string, string> = {};
try {
  for (const p of PICTURES) {
    // -s 1.5: more pixels than shown, for sharp text, without a heavy file. -b white: see the note above.
    const args = ["-q", "-i", join(pkg, p.source), "-o", join(pkg, p.image), "-t", "default", "-b", "white", "-s", "1.5"];
    if (process.env.MMDC_PUPPETEER_CONFIG) args.push("-p", process.env.MMDC_PUPPETEER_CONFIG);
    if (process.env.MMDC) run(process.env.MMDC, args, scratch);
    else run("npx", ["--yes", "-p", MERMAID_CLI, "mmdc", ...args], scratch);
    recorded[p.image] = createHash("sha256").update(readFileSync(join(pkg, p.source))).digest("hex");
    console.log(`  rendered ${p.image}`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
writeFileSync(join(pkg, "docs/assets/rendered.json"), `${JSON.stringify(recorded, null, 2)}\n`);

console.log("\n3. Check");
run(process.execPath, [...process.execArgv, join(pkg, "test/readme.ts")], pkg);
