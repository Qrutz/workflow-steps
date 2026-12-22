/**
 * `workflow-steps mcp`: a Model Context Protocol server on stdio. See docs/mcp.md.
 *
 * Newline-delimited JSON-RPC 2.0 on stdin and stdout, written by hand so the package
 * keeps one runtime dependency. Stdout carries protocol messages only; logs go to stderr.
 * It serves both eras of the protocol: clients that open with `initialize` (2025-11-25
 * and earlier) and clients that put the version in each request's `_meta` (2026-07-28).
 */

import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { GENERATOR } from "./analyse.js";
import { UsageError } from "./cli/args.js";
import type { Io } from "./cli/args.js";
import { callTool, isTool, TOOLS } from "./mcp/tools.js";

export const MCP_HELP = `  workflow-steps mcp                MCP server on stdio with the tools analyse, check and diff.
`;

/** Newest first. 2026-07-28 is stateless; the rest open with `initialize`. */
export const PROTOCOL_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const HANDSHAKE_VERSIONS = PROTOCOL_VERSIONS.slice(1);

const META = "io.modelcontextprotocol/";
const SERVER_INFO = { name: GENERATOR.name, version: GENERATOR.version };
const CAPABILITIES = { tools: {} };
const INSTRUCTIONS = "Static step diagrams for Temporal TypeScript workflows. The tools read source files and never run them. "
  + "Start with analyse on the workflows directory; set workflow to narrow a large result.";
/** How long a client may cache the tool list and discovery result. They only change with the package version. */
const CACHE = { ttlMs: 3_600_000, cacheScope: "public" };

const CODE = { parse: -32700, request: -32600, method: -32601, params: -32602, internal: -32603, version: -32022 };

class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) { super(message); }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
type Id = string | number | null;
const failure = (id: Id, code: number, message: string, data?: unknown) =>
  ({ jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } });

/** Answers one request. Returns the `result`, or throws an RpcError. */
async function handle(method: string, params: Obj, io: Io): Promise<Obj> {
  const meta = isObj(params._meta) ? params._meta : {};
  const version = meta[`${META}protocolVersion`];
  const stateless = version !== undefined;
  if (stateless) {
    if (typeof version !== "string" || !PROTOCOL_VERSIONS.includes(version)) throw new RpcError(CODE.version, "Unsupported protocol version", { supported: PROTOCOL_VERSIONS, requested: version });
    if (!isObj(meta[`${META}clientCapabilities`])) throw new RpcError(CODE.params, `_meta needs ${META}clientCapabilities`);
  }
  // A stateless result says it is complete and names the server, since there was no handshake.
  const done = (result: Obj): Obj => stateless ? { resultType: "complete", ...result, _meta: { [`${META}serverInfo`]: SERVER_INFO } } : result;

  switch (method) {
    case "initialize": {
      const asked = params.protocolVersion;
      const protocolVersion = typeof asked === "string" && HANDSHAKE_VERSIONS.includes(asked) ? asked : HANDSHAKE_VERSIONS[0];
      return { protocolVersion, capabilities: CAPABILITIES, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS };
    }
    case "server/discover":
      if (!stateless) throw new RpcError(CODE.params, `server/discover needs ${META}protocolVersion in _meta`);
      return done({ supportedVersions: PROTOCOL_VERSIONS, capabilities: CAPABILITIES, instructions: INSTRUCTIONS, ...CACHE });
    case "ping":
      return done({});
    case "tools/list":
      return done({ tools: TOOLS, ...(stateless ? CACHE : {}) });
    case "tools/call": {
      const { name, arguments: args = {} } = params;
      if (typeof name !== "string" || !isTool(name)) throw new RpcError(CODE.params, `Unknown tool: ${String(name)}`);
      if (!isObj(args)) throw new RpcError(CODE.params, "arguments must be an object");
      return done({ ...(await callTool(name, args, io)) });
    }
    default:
      throw new RpcError(CODE.method, `Method not found: ${method}`);
  }
}

/** One line in, at most one message out. Notifications and stray responses get no answer. */
async function onLine(line: string, io: Io): Promise<Obj | undefined> {
  let msg: unknown;
  try { msg = JSON.parse(line); } catch { return failure(null, CODE.parse, "Parse error: a line is not valid JSON"); }
  const id = isObj(msg) && (typeof msg.id === "string" || typeof msg.id === "number") ? msg.id : null;
  if (!isObj(msg) || msg.jsonrpc !== "2.0") return failure(id, CODE.request, "Invalid Request: expected one JSON-RPC 2.0 object per line");
  if (typeof msg.method !== "string") return "result" in msg || "error" in msg ? undefined : failure(id, CODE.request, "Invalid Request: no method");
  if (!("id" in msg)) return undefined;
  if (id === null) return failure(null, CODE.request, "Invalid Request: id must be a string or a number");
  if (msg.params !== undefined && !isObj(msg.params)) return failure(id, CODE.params, "Invalid params: params must be an object");
  try {
    return { jsonrpc: "2.0", id, result: await handle(msg.method, msg.params ?? {}, io) };
  } catch (e) {
    if (e instanceof RpcError) return failure(id, e.code, e.message, e.data);
    io.err(`workflow-steps mcp: ${msg.method} failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
    return failure(id, CODE.internal, `Internal error: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Serves until `input` ends. Requests are answered one at a time, in order. */
export async function serveMcp(input: Readable, io: Io): Promise<number> {
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (line.trim() === "") continue;
    const reply = await onLine(line, io);
    if (reply) io.out(`${JSON.stringify(reply)}\n`);
  }
  return 0;
}

export async function runMcp(argv: string[], io: Io): Promise<number> {
  const first = argv[0];
  if (first !== undefined) throw new UsageError(first.startsWith("-") ? `unknown option ${first.split("=")[0]} for mcp: it takes no options` : `unexpected argument ${first}: mcp takes no arguments`);
  return serveMcp(process.stdin, io);
}
