/** `workflow-steps diff <before.json> <after.json>`: what changed between two step graphs. */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { diffIR, formatDiff } from "../diff.js";
import type { StepsIR } from "../ir.js";
import { parseArgs, UsageError } from "./args.js";
import type { Io } from "./args.js";

export const DIFF_HELP = `  workflow-steps diff <before.json> <after.json> [--format text|markdown|json] [--exit-code]
`;

const VALUE_FLAGS = new Set(["format"]);

export async function runDiff(argv: string[], io: Io): Promise<number> {
  const args = parseArgs(argv, VALUE_FLAGS);
  const [a, b] = args._;
  if (!a || !b) throw new UsageError("diff needs two IR files: workflow-steps diff before.json after.json");
  const read = (p: string) => JSON.parse(readFileSync(resolve(io.cwd, p), "utf8")) as StepsIR;
  const d = diffIR(read(a), read(b));
  const format = args.flags.get("format")?.[0] ?? "text";
  io.out(format === "json" ? `${JSON.stringify(d, null, 2)}\n` : formatDiff(d, format === "markdown" ? "markdown" : "text"));
  return args.flags.has("exit-code") && !d.same ? 1 : 0;
}
