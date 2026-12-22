/**
 * A commit as a source tree for the analyser, read straight from git objects with
 * `git ls-tree` and `git cat-file`. Nothing is checked out, no worktree is made and no
 * file is written, so the working tree and the index are never touched.
 */

import { spawnSync } from "node:child_process";
import ts from "typescript";
import { analyseProject } from "./analyse.js";
import type { Host } from "./analyse.js";
import type { StepsConfig } from "./config.js";
import type { StepsIR } from "./ir.js";

/** Not a repository, an unknown ref, git missing. The message is one sentence a person can act on. */
export class GitError extends Error {}

/**
 * The repository may not be trusted (an agent can point the MCP server at any checkout), and
 * its config can name programs for git to run. None of the reading commands below needs one,
 * so turn off what can: the fsmonitor hook, and git fetching missing objects by itself.
 *
 * A partial clone (`--filter=blob:none`) does not hold old file contents, so reading a
 * commit needs one fetch. That fetch is made on purpose, once, in `snapshot`, and only when
 * the caller allowed it: the command line does, the MCP server and the library default do not.
 */
const SAFE = ["-c", "core.fsmonitor=false"];

function git(cwd: string, args: string[], input?: string, network = false): { ok: boolean; out: Buffer; err: string } {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", ...(network ? {} : { GIT_NO_LAZY_FETCH: "1" }) };
  const r = spawnSync("git", [...SAFE, ...args], { cwd, ...(input !== undefined ? { input } : {}), maxBuffer: 1 << 30, env });
  if (r.error) throw new GitError((r.error as NodeJS.ErrnoException).code === "ENOENT" ? "git is not installed or not on the PATH" : `could not run git: ${r.error.message}`);
  return { ok: r.status === 0, out: r.stdout, err: r.stderr.toString("utf8").trim() };
}

export interface Repo {
  /** The top of the working tree, forward slashes. */
  root: string;
  /** Where `cwd` is inside it: "" at the top, else "packages/app/". */
  prefix: string;
  /** May git fetch file contents that a partial clone does not hold. */
  fetch: boolean;
}

/** `fetch`: allow one fetch of file contents when the repository is a partial clone. Default false. */
export function openRepo(cwd: string, options: { fetch?: boolean } = {}): Repo {
  const r = git(cwd, ["rev-parse", "--show-toplevel", "--show-prefix"]);
  if (!r.ok) throw new GitError(`not a git repository: ${cwd}. --base and --head read commits from the repository that holds this directory; to compare two directories outside git use --before and --after.`);
  const [root = "", prefix = ""] = r.out.toString("utf8").split("\n");
  return { root: root.replace(/\\/g, "/"), prefix, fetch: options.fetch === true };
}

/** A path as given on the command line, relative to the top of the repository. Undefined when it points outside. */
export function repoPath(repo: Repo, given: string): string | undefined {
  const parts: string[] = [];
  const from = given.replace(/\\/g, "/");
  const abs = from.startsWith("/") || /^[A-Za-z]:\//.test(from);
  if (abs && from !== repo.root && !from.startsWith(`${repo.root}/`)) return undefined;
  for (const seg of (abs ? from.slice(repo.root.length) : `${repo.prefix}${from}`).split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { if (parts.length === 0) return undefined; parts.pop(); continue; }
    parts.push(seg);
  }
  return parts.join("/");
}

export interface Snapshot {
  /** The ref as it was given. */
  ref: string;
  /** The commit it resolved to. */
  commit: string;
  /** Every file in the commit, relative to the top of the repository. */
  has(path: string): boolean;
  paths(): Iterable<string>;
  read(path: string): string | undefined;
  /** Read many files with one git process. */
  preload(paths: string[]): void;
}

/** What to run when a ref is missing from a shallow clone, which is what CI checks out by default. */
function fetchHint(ref: string): string {
  const remote = /^origin\/(.+)$/.exec(ref);
  const how = /^[0-9a-f]{7,40}$/i.test(ref) ? `git fetch --no-tags --depth=1 origin ${ref}`
    : remote ? `git fetch --no-tags --depth=1 origin +refs/heads/${remote[1]}:refs/remotes/origin/${remote[1]}`
    : `git fetch --no-tags --depth=1 origin +refs/heads/${ref}:refs/remotes/origin/${ref} (then use --base origin/${ref})`;
  return `This is a shallow clone, so the commit may simply not be fetched. Run: ${how}. In GitHub Actions, "fetch-depth: 0" on actions/checkout fetches everything.`;
}

const isShallow = (repo: Repo) => git(repo.root, ["rev-parse", "--is-shallow-repository"]).out.toString("utf8").trim() === "true";

export function resolveCommit(repo: Repo, ref: string): string {
  // A ref is passed to git as an argument. One that starts with a dash would be read as an option.
  if (ref === "" || ref.startsWith("-")) throw new GitError(`not a git ref: "${ref}"`);
  const r = git(repo.root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
  if (!r.ok) throw new GitError(`unknown git ref "${ref}": it does not name a commit in this repository.${isShallow(repo) ? ` ${fetchHint(ref)}` : ""}`);
  return r.out.toString("utf8").trim();
}

/** The commit two refs both come from: what a pull request is compared against. */
export function mergeBase(repo: Repo, a: string, b: string): string {
  const r = git(repo.root, ["merge-base", resolveCommit(repo, a), resolveCommit(repo, b)]);
  if (!r.ok) throw new GitError(`"${a}" and "${b}" have no common ancestor in this repository.${isShallow(repo) ? " This is a shallow clone, so the history between them may not be fetched. Run: git fetch --unshallow. In GitHub Actions, use \"fetch-depth: 0\" on actions/checkout." : ""}`);
  return r.out.toString("utf8").trim();
}

export function snapshot(repo: Repo, ref: string, commit = resolveCommit(repo, ref)): Snapshot {
  const tree = git(repo.root, ["ls-tree", "-r", "-z", "--full-tree", commit]);
  if (!tree.ok) throw new GitError(`could not list the files of ${ref}: ${tree.err}`);
  // "<mode> <type> <sha>\t<path>". Only regular files: a symlink or a submodule is not source to read.
  const blobs = new Map<string, string>();
  for (const line of tree.out.toString("utf8").split("\0")) {
    const m = /^(100644|100755) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(line);
    if (m) blobs.set(m[3]!, m[2]!);
  }
  const cache = new Map<string, string | undefined>();
  /**
   * A partial clone holds commits and trees and leaves file contents on the remote until
   * they are needed. Find which of the wanted files are not here and get them in one fetch,
   * the way git itself would, or say exactly why not.
   */
  const ensure = (want: string[]): void => {
    const present = git(repo.root, ["cat-file", "--batch-check"], want.map((p) => `${blobs.get(p)}\n`).join(""));
    const lines = present.out.toString("utf8").split("\n");
    const missing = want.filter((_, i) => lines[i]?.endsWith(" missing"));
    if (missing.length === 0) return;
    const what = `${missing.length === 1 ? `the contents of ${missing[0]}` : `the contents of ${missing.length} files (${missing[0]} and others)`} at ${ref}`;
    const remote = /^remote\.([\w./-]+)\.promisor true$/m.exec(git(repo.root, ["config", "--get-regexp", "^remote\\..*\\.promisor$"]).out.toString("utf8"))?.[1];
    if (!remote || remote.startsWith("-")) throw new GitError(`cannot read ${what}: the objects are not in this repository and it has no remote to get them from. Run "git fsck" to see what is missing.`);
    const why = `this is a partial clone (made with --filter), so old file contents stay on the remote "${remote}" until they are asked for`;
    if (!repo.fetch) throw new GitError(`cannot read ${what}: ${why}, and fetching is turned off here. Download them first, then run this again: git -C "${repo.root}" archive --format=tar --output=/dev/null ${commit}`);
    const fetched = git(repo.root, ["-c", "fetch.negotiationAlgorithm=noop", "fetch", remote, "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", "--filter=blob:none", "--stdin"], missing.map((p) => `${blobs.get(p)}\n`).join(""), true);
    if (!fetched.ok) throw new GitError(`cannot read ${what}: ${why}, and fetching them failed (${fetched.err.split("\n").pop() || "git fetch failed"}). Check that "${remote}" can be reached, then run this again.`);
  };
  const preload = (paths: string[]): void => {
    const want = paths.filter((p) => blobs.has(p) && !cache.has(p));
    if (want.length === 0) return;
    ensure(want);
    const r = git(repo.root, ["cat-file", "--batch"], want.map((p) => `${blobs.get(p)}\n`).join(""));
    if (!r.ok) throw new GitError(`could not read files of ${ref}: ${r.err}`);
    // Per object: "<sha> blob <size>\n", then exactly <size> bytes, then "\n".
    let at = 0;
    for (const p of want) {
      const nl = r.out.indexOf(10, at);
      const size = Number(r.out.subarray(at, nl).toString("latin1").split(" ")[2]);
      if (nl < 0 || !Number.isInteger(size)) throw new GitError(`could not read ${p} at ${ref}`);
      cache.set(p, r.out.subarray(nl + 1, nl + 1 + size).toString("utf8"));
      at = nl + 1 + size + 1;
    }
  };
  return {
    ref, commit,
    has: (p) => blobs.has(p),
    paths: () => blobs.keys(),
    read: (p) => { if (!cache.has(p)) { if (blobs.has(p)) preload([p]); else cache.set(p, undefined); } return cache.get(p); },
    preload,
  };
}

// The same rules as `findEntries` in node.ts, applied to a commit's file list.
const SKIP_DIR = new Set(["node_modules", "dist", "build", "lib", "out", "coverage", ".git"]);
const isSource = (name: string) => /\.(ts|tsx|mts|cts)$/.test(name) && !/\.d\.[cm]?ts$/.test(name) && !/\.(test|spec)\.[cm]?tsx?$/.test(name);

/**
 * The source files a path stands for in a commit: the file itself, or every source file
 * under the directory. Undefined when the path does not exist in that commit.
 */
export function snapshotEntries(snap: Snapshot, path: string): string[] | undefined {
  if (path !== "" && snap.has(path)) return [path];
  const under = path === "" ? "" : `${path}/`;
  let exists = false;
  const out: string[] = [];
  for (const p of snap.paths()) {
    if (!p.startsWith(under)) continue;
    exists = true;
    const segs = p.slice(under.length).split("/");
    const name = segs.pop()!;
    if (segs.some((s) => SKIP_DIR.has(s) || s.startsWith(".")) || !isSource(name)) continue;
    out.push(p);
  }
  return exists ? out.sort() : undefined;
}

/**
 * The analyser's view of a commit. Files are addressed as if the commit were checked out
 * at `repo.root`, so paths and relative imports work as they do on disk. With a tsconfig
 * (read from the same commit) `paths` aliases resolve inside the commit too.
 */
export function snapshotHost(repo: Repo, snap: Snapshot, project?: string): Host {
  const rel = (p: string): string | undefined => (p.startsWith(`${repo.root}/`) ? p.slice(repo.root.length + 1) : undefined);
  const fileExists = (p: string) => { const r = rel(p.replace(/\\/g, "/")); return r !== undefined && snap.has(r); };
  const readFile = (p: string) => { const r = rel(p.replace(/\\/g, "/")); return r === undefined ? undefined : snap.read(r); };
  if (!project || !snap.has(project)) return { readFile };
  const file = `${repo.root}/${project}`;
  const dir = file.slice(0, file.lastIndexOf("/"));
  const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(file, readFile).config ?? {}, { useCaseSensitiveFileNames: true, fileExists, readFile, readDirectory: () => [] }, dir);
  const resolveModule = (specifier: string, fromFile: string): string | undefined => {
    const r = ts.resolveModuleName(specifier, fromFile, parsed.options, { fileExists, readFile }).resolvedModule;
    if (!r || r.isExternalLibraryImport || /\.d\.[cm]?ts$/.test(r.resolvedFileName) || r.resolvedFileName.includes("/node_modules/")) return undefined;
    return r.resolvedFileName.replace(/\\/g, "/");
  };
  return { readFile, resolveModule };
}

export interface AnalyseRefOptions {
  /** Any directory inside the repository. Relative `paths` are resolved against it. Default: the working directory. */
  cwd?: string;
  /** A commit, branch or tag. */
  ref: string;
  /** Files or directories. A path that does not exist at the ref is listed in `missing`, not an error. */
  paths: string[];
  /** A tsconfig.json, read from the same commit, for `paths` aliases. */
  project?: string;
  config?: StepsConfig;
  sites?: boolean;
  /** In a partial clone, let git fetch the file contents it does not hold. Default false: nothing reaches the network. */
  fetch?: boolean;
}

/** Analyse the workflows of one commit without checking it out. File paths in the result are relative to the top of the repository. */
export function analyseRef(opts: AnalyseRefOptions): { ir: StepsIR; commit: string; missing: string[] } {
  const repo = openRepo(opts.cwd ?? process.cwd(), { fetch: opts.fetch === true });
  const snap = snapshot(repo, opts.ref);
  const entries: string[] = [];
  const missing: string[] = [];
  for (const given of opts.paths) {
    const path = repoPath(repo, given);
    const found = path === undefined ? undefined : snapshotEntries(snap, path);
    if (found) entries.push(...found); else missing.push(given);
  }
  const project = opts.project ? repoPath(repo, opts.project) : undefined;
  const unique = [...new Set(entries)];
  snap.preload(unique);
  const ir = analyseProject({
    entries: unique.map((p) => `${repo.root}/${p}`), host: snapshotHost(repo, snap, project), root: repo.root,
    ...(opts.config ? { config: opts.config } : {}), ...(opts.sites !== undefined ? { sites: opts.sites } : {}),
  });
  return { ir, commit: snap.commit, missing };
}
