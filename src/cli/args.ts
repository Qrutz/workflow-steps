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
  /** May a command reach the network (diff: fetch file contents a partial clone lacks). Absent means no, which is what the MCP server gets. */
  network?: boolean;
}

export const processIo = (): Io => ({
  out: (t) => { process.stdout.write(t); },
  err: (t) => { process.stderr.write(t); },
  cwd: process.cwd(),
  network: true,
});

/** Exit codes, the same for every command. */
export const EXIT = { ok: 0, failed: 1, usage: 2 } as const;

/** A bad flag, a missing file, unreadable input: exit 2 with one sentence. */
export class UsageError extends Error {}

export interface Args { _: string[]; flags: Map<string, string[]> }

/**
 * `valueFlags` take a value (`--format json` or `--format=json`). When `booleanFlags` is
 * given, any other flag is a UsageError that suggests the closest known one.
 */
export function parseArgs(argv: string[], valueFlags: ReadonlySet<string>, booleanFlags?: ReadonlySet<string>): Args {
  const out: Args = { _: [], flags: new Map() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h") { out.flags.set("help", []); continue; }
    if (a === "-v") { out.flags.set("version", []); continue; }
    if (!a.startsWith("-") || a === "-") { out._.push(a); continue; }
    if (!a.startsWith("--")) {
      if (booleanFlags) throw new UsageError(`unknown option ${a}${suggest(a.slice(1), [...valueFlags, ...booleanFlags])}`);
      out._.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (booleanFlags && !valueFlags.has(name) && !booleanFlags.has(name)) {
      throw new UsageError(`unknown option --${name}${suggest(name, [...valueFlags, ...booleanFlags])}`);
    }
    const list = out.flags.get(name) ?? [];
    if (valueFlags.has(name)) {
      const v = eq < 0 ? argv[++i] : a.slice(eq + 1);
      if (v === undefined) throw new UsageError(`--${name} needs a value`);
      list.push(v);
    } else if (booleanFlags && eq >= 0) throw new UsageError(`--${name} takes no value`);
    out.flags.set(name, list);
  }
  return out;
}

/** ` (did you mean --format?)` when one known flag is close, else empty. */
function suggest(name: string, known: string[]): string {
  let best: string | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const k of known) {
    const d = distance(name, k);
    if (d < bestDist) { best = k; bestDist = d; }
  }
  return best !== undefined && (bestDist <= Math.max(1, Math.floor(name.length / 3)) || (name.length >= 3 && best.startsWith(name))) ? ` (did you mean --${best}?)` : "";
}

/** Levenshtein distance. */
function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}
