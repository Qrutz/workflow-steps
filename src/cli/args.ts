/**
 * Shared by every command: argument parsing and the I/O seam.
 *
 * A command is `(argv, io) => Promise<exit code>`. It writes only through `io`, and
 * resolves relative paths against `io.cwd`, so the MCP server can call it in-process.
 */

export interface Io {
  /** stdout: the result, and nothing else. */
  out(text: string): void;
  /** stderr: diagnostics, progress, findings a person reads. */
  err(text: string): void;
  cwd: string;
}

export const processIo = (): Io => ({
  out: (t) => { process.stdout.write(t); },
  err: (t) => { process.stderr.write(t); },
  cwd: process.cwd(),
});

/** Exit codes, the same for every command. */
export const EXIT = { ok: 0, failed: 1, usage: 2 } as const;

/** A bad flag, a missing file, unreadable input: exit 2 with one sentence. */
export class UsageError extends Error {}

export interface Args { _: string[]; flags: Map<string, string[]> }

export function parseArgs(argv: string[], valueFlags: ReadonlySet<string>): Args {
  const out: Args = { _: [], flags: new Map() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h") { out.flags.set("help", []); continue; }
    if (a === "-v") { out.flags.set("version", []); continue; }
    if (!a.startsWith("--")) { out._.push(a); continue; }
    const eq = a.indexOf("=");
    const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
    const list = out.flags.get(name) ?? [];
    if (valueFlags.has(name)) {
      const v = eq < 0 ? argv[++i] : a.slice(eq + 1);
      if (v === undefined) throw new UsageError(`--${name} needs a value`);
      list.push(v);
    }
    out.flags.set(name, list);
  }
  return out;
}
