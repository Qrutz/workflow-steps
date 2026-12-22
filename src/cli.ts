#!/usr/bin/env node
/**
 * The bin entry: picks the command, owns the process, maps errors to exit codes.
 * Each command lives in its own module and never touches `process` directly.
 * The contract is docs/cli.md.
 */

import { GENERATOR } from "./analyse.js";
import { EXIT, processIo } from "./cli/args.js";
import { ANALYSE_HELP, runAnalyse } from "./cli/analyse.js";
import { DIFF_HELP, runDiff } from "./cli/diff.js";
import { MCP_HELP, runMcp } from "./mcp.js";

const HELP = `workflow-steps ${GENERATOR.version}
Static step diagrams for Temporal TypeScript workflows. Nothing is executed.

Usage
${ANALYSE_HELP}
${DIFF_HELP}
${MCP_HELP}
  -h, --help                        This text. After a command: that command's usage.
  -v, --version                     The version.

Exit codes: 0 ok, 1 a check failed, 2 bad usage or unreadable input.
`;

const usage = (text: string) => `Usage\n${text}\nExit codes: 0 ok, 1 a check failed, 2 bad usage or unreadable input.\n`;

async function main(argv: string[]): Promise<number> {
  const io = processIo();
  const help = argv.includes("--help") || argv.includes("-h");
  if (argv[0] === "diff") return help ? (io.out(usage(DIFF_HELP)), EXIT.ok) : runDiff(argv.slice(1), io);
  if (argv[0] === "mcp") return help ? (io.out(usage(MCP_HELP)), EXIT.ok) : runMcp(argv.slice(1), io);
  if (argv.length === 0 || help) { io.out(HELP); return EXIT.ok; }
  if (argv.includes("--version") || argv.includes("-v")) { io.out(`${GENERATOR.version}\n`); return EXIT.ok; }
  return runAnalyse(argv, io);
}

// Every failure is one sentence on stderr, and exit 2. With --json, stdout says so too.
const argv = process.argv.slice(2);
main(argv).then((code) => { process.exitCode = code; }, (err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`workflow-steps: ${message}\n`);
  if (argv.includes("--json")) process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
  process.exitCode = EXIT.usage;
});
