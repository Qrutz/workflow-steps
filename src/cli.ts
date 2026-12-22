#!/usr/bin/env node
/**
 * The bin entry: picks the command, owns the process, maps errors to exit codes.
 * Each command lives in its own module and never touches `process` directly.
 * The contract is docs/cli.md.
 */

import { GENERATOR } from "./analyse.js";
import { EXIT, processIo, UsageError } from "./cli/args.js";
import { ANALYSE_HELP, runAnalyse } from "./cli/analyse.js";
import { DIFF_HELP, runDiff } from "./cli/diff.js";
import { MCP_HELP, runMcp } from "./mcp.js";

const HELP = `workflow-steps ${GENERATOR.version}
Static step diagrams for Temporal TypeScript workflows. Nothing is executed.

Usage
${ANALYSE_HELP}
${DIFF_HELP}
${MCP_HELP}
  -h, --help                        This text.
  -v, --version                     The version.

Exit codes: 0 ok, 1 a check failed, 2 bad usage or unreadable input.
`;

async function main(argv: string[]): Promise<number> {
  const io = processIo();
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) { io.out(HELP); return EXIT.ok; }
  if (argv.includes("--version") || argv.includes("-v")) { io.out(`${GENERATOR.version}\n`); return EXIT.ok; }
  if (argv[0] === "diff") return runDiff(argv.slice(1), io);
  if (argv[0] === "mcp") return runMcp(argv.slice(1), io);
  return runAnalyse(argv, io);
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err: unknown) => {
  process.stderr.write(`workflow-steps: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = err instanceof UsageError ? EXIT.usage : EXIT.usage;
});
