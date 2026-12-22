/** `workflow-steps mcp`: a Model Context Protocol server on stdio. Not built yet. */

import { UsageError } from "./cli/args.js";
import type { Io } from "./cli/args.js";

export const MCP_HELP = `  workflow-steps mcp                 MCP server on stdio: analyse, check, diff.
`;

export async function runMcp(_argv: string[], _io: Io): Promise<number> {
  throw new UsageError("the mcp command is not built yet");
}
