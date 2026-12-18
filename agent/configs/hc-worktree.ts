#!/usr/bin/env node
// hc-worktree.ts — an hc launching parent's own task tree: creation receipt, occupancy check and guarded non-force removal.
// Run it from the launching parent Pi's bash tool in its hc terminal:
//   node <agent-dir>/configs/hc-worktree.ts create <source repo> <branch> <path> <base commit> <receipt file>
//   node <agent-dir>/configs/hc-worktree.ts check <receipt file> <receipt sha256>
//   node <agent-dir>/configs/hc-worktree.ts remove <receipt file> <receipt sha256> [--ignored-preserved]
//   node <agent-dir>/configs/hc-worktree.ts occupants <dir>
// Exit 0 done or empty; 1 refused or failed: keep the tree; 2 occupied; 3 occupancy unknown: keep it and retry later.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, sep } from "node:path";

class Stop extends Error {
  code: number;
  constructor(message: string, code = 1) { super(message); this.code = code; }
}

interface Parent { session: string; file: string; terminal: string; core: string }
interface Receipt { version: 1; state: "created"; addExit: 0; repo: string; branch: string; base: string; root: string; admin: string; common: string; rootId: string; adminId: string; parent: Parent }

// Every probe runs from / so this helper never occupies the tree it inspects.
function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  const r = spawnSync(cmd, args, { cwd: "/", env, maxBuffer: 256 * 1024 * 1024 });
  return { code: r.status ?? -1, out: r.stdout?.toString("utf8") ?? "", raw: r.stdout?.toString("latin1") ?? "", err: `${r.stderr?.toString("utf8") ?? ""}${r.error ? String(r.error) : ""}`.trim() };
}
function ok(cmd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  const r = run(cmd, args, env);
  if (r.code !== 0) throw new Stop(`${cmd} ${args.join(" ")} exited ${r.code}: ${r.err}`);
  return r.out.trim();
}

// Inherited repository-local variables (GIT_DIR, GIT_INDEX_FILE, GIT_CONFIG_PARAMETERS...) would point every check and the removal elsewhere.
const gitEnv: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
function scrubGitEnv() {
  for (const name of ok("git", ["rev-parse", "--local-env-vars"]).split("\n")) if (name) delete gitEnv[name];
}
const gitRun = (args: string[]) => run("git", args, gitEnv);
const git = (args: string[]) => ok("git", args, gitEnv);
// A path may contain newlines or trailing spaces: strip only Git's own line terminator.
function gitPath(args: string[]): string {
  const r = gitRun(args);
  if (r.code !== 0 || r.out.length < 2 || !r.out.endsWith("\n")) throw new Stop(`git ${args.join(" ")} exited ${r.code}: ${r.err}`);
  return r.out.slice(0, -1);
}

const exists = (path: string) => { try { lstatSync(path); return true; } catch { return false; } };
const under = (root: string, path: string) => path === root || path.startsWith(root + sep);
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

// Canonical even when the path, or a tail of it, no longer exists.
function canonical(path: string): string {
  if (!isAbsolute(path)) throw new Stop(`${JSON.stringify(path)} is not absolute`);
  try { return realpathSync.native(path); }
  catch {
    const parent = dirname(path);
    if (parent === path) throw new Stop(`Cannot resolve ${path}`);
    return join(canonical(parent), basename(path));
  }
}

// Device, inode and birth time: a tree a human removed and re-added at the same path and branch gets a new identity.
function identity(path: string): string {
  const s = statSync(path, { bigint: true });
  if (s.birthtimeNs <= 0n) throw new Stop(`${path}: birth time is indeterminate`);
  return `${s.dev}:${s.ino}:${s.birthtimeNs}`;
}

function ancestors(): Set<number> {
  const found = new Set<number>();
  for (let pid = process.ppid, depth = 0; pid > 1 && depth < 64; depth++) {
    found.add(pid);
    const r = run("ps", ["-o", "ppid=", "-p", String(pid)]);
    if (r.code !== 0) break;
    pid = Number(r.out.trim());
  }
  return found;
}

// The parent Pi's bash tool exports its session; its hc terminal's foreground process must be our ancestor.
function parent(): Parent {
  const { PI_SESSION_ID: session, PI_SESSION_FILE: file, HC_TERMINAL_ID: terminal } = process.env;
  if (!session || !file || !terminal) throw new Stop("Run this from the launching parent Pi's bash tool in its hc terminal: PI_SESSION_ID, PI_SESSION_FILE and HC_TERMINAL_ID are required");
  const core = (JSON.parse(ok("hc", ["server", "status", "--json"])) as { core?: { id?: unknown } }).core?.id;
  const t = JSON.parse(ok("hc", ["get", terminal, "--json"])) as { state?: unknown; foreground?: { pid?: unknown } };
  if (typeof core !== "string" || !core) throw new Stop("hc core identity is unavailable");
  if (t.state !== "live" || typeof t.foreground?.pid !== "number" || !ancestors().has(t.foreground.pid)) {
    throw new Stop(`hc terminal ${terminal}'s foreground process is not this parent Pi`);
  }
  return { session, file: realpathSync.native(file), terminal, core };
}

function readTree(root: string) {
  const path = (flag: string) => realpathSync.native(gitPath(["-C", root, "rev-parse", "--path-format=absolute", flag]));
  return { top: path("--show-toplevel"), admin: path("--git-dir"), common: path("--git-common-dir"),
    head: git(["-C", root, "rev-parse", "--verify", "HEAD"]), branch: git(["-C", root, "symbolic-ref", "--quiet", "HEAD"]) };
}

// The only worktree-list reader: NUL-delimited records, untrimmed, so a newline in a path cannot split or hide a checkout.
function worktrees(repo: string): { path: string; branch?: string }[] {
  const r = gitRun(["-C", repo, "worktree", "list", "--porcelain", "-z"]);
  if (r.code !== 0) throw new Stop(`git worktree list exited ${r.code}: ${r.err}`);
  const records: { path: string; branch?: string }[] = [];
  let current: { path: string; branch?: string } | undefined;
  for (const field of r.out.split("\0")) {
    if (field === "") { if (current) records.push(current); current = undefined; }
    else if (field.startsWith("worktree ")) { if (current) throw new Stop("Malformed git worktree list"); current = { path: field.slice(9) }; }
    else if (!current) throw new Stop("Malformed git worktree list");
    else if (field.startsWith("branch ")) current.branch = field.slice(7);
  }
  if (current || !records.length) throw new Stop("Malformed git worktree list");
  return records;
}

function create(repoArg: string, branch: string, pathArg: string, baseArg: string, receiptArg: string) {
  const who = parent();
  const repo = realpathSync.native(repoArg);
  const root = canonical(pathArg);
  const ref = `refs/heads/${branch}`;
  if (gitRun(["check-ref-format", ref]).code !== 0) throw new Stop(`${branch} is not a valid branch name`);
  if (gitRun(["-C", repo, "show-ref", "--verify", "--quiet", ref]).code !== 1) throw new Stop(`Branch ${branch} exists or is unreadable; nothing was created`);
  const base = git(["-C", repo, "rev-parse", "--verify", "--end-of-options", `${baseArg}^{commit}`]);
  const common = realpathSync.native(gitPath(["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"]));
  // The receipt lives in an existing directory outside every checkout of this repository, reserved before the add.
  let receiptPath: string;
  try { receiptPath = join(realpathSync.native(dirname(receiptArg)), basename(receiptArg)); }
  catch (error) { throw new Stop(`Receipt directory is unusable: ${errorText(error)}; nothing was created`); }
  const inside = [root, ...worktrees(repo).map((tree) => canonical(tree.path))].find((tree) => under(tree, receiptPath));
  if (inside) throw new Stop(`Receipt ${receiptPath} is inside checkout ${inside}; choose a path outside every task tree. Nothing was created`);
  let fd: number;
  try { fd = openSync(receiptPath, "wx", 0o600); }
  catch (error) { throw new Stop(`Cannot reserve receipt ${receiptPath}: ${errorText(error)}; nothing was created`); }
  const record = (data: object) => {
    const text = `${JSON.stringify(data, null, 2)}\n`;
    ftruncateSync(fd, 0);
    writeSync(fd, text, 0);
    return text;
  };
  const fields = { version: 1, repo, branch: ref, base, root, common, parent: who };
  try {
    record({ ...fields, state: "reserved" });
    try {
      mkdirSync(dirname(root), { recursive: true });
      mkdirSync(root); // Exclusive reservation; Git accepts our empty directory and a competing creator's path is never adopted.
    } catch (error) {
      record({ ...fields, state: "refused", reason: errorText(error) });
      throw new Stop(`Cannot reserve ${root}: ${errorText(error)}; nothing was created there by this parent`);
    }
    const add = gitRun(["-C", repo, "worktree", "add", "-b", branch, root, base]);
    console.log(`git worktree add exit ${add.code}`);
    const kept = `This parent reserved ${root} with mkdir, so it may be empty or partial, and owns nothing there: the receipt records state "failed". Leave the directory and any branch for inspection; never remove them.`;
    if (add.code !== 0) {
      record({ ...fields, state: "failed", addExit: add.code, reason: add.err });
      throw new Stop(`git worktree add failed: ${add.err} ${kept}`);
    }
    let receipt: Receipt;
    try {
      const tree = readTree(root);
      const mismatch = [tree.top !== root && "top level", tree.common !== common && "common directory", tree.admin === common && "linked admin directory",
        tree.branch !== ref && "branch", tree.head !== base && "HEAD"].filter(Boolean);
      if (mismatch.length) throw new Stop(`readback mismatch: ${mismatch.join(", ")}`);
      receipt = { ...fields, version: 1, state: "created", addExit: 0, admin: tree.admin, rootId: identity(root), adminId: identity(tree.admin) };
    } catch (error) {
      record({ ...fields, state: "failed", addExit: 0, reason: errorText(error) });
      throw new Stop(`${errorText(error)}. ${kept}`);
    }
    const text = record(receipt);
    console.log(text + `receipt ${receiptPath} sha256 ${createHash("sha256").update(text).digest("hex")}`);
  } finally {
    closeSync(fd);
  }
}

// lsof -F under LC_ALL=C escapes names: \\ \t \n \r \b \f and \xNN decode exactly; a control character prints as ^X,
// indistinguishable from a literal ^. Returns the decoded bytes up to the first ambiguity.
function lsofName(raw: string): { bytes: Buffer; exact: boolean } {
  const out: number[] = [];
  const simple: Record<string, number> = { "\\": 92, t: 9, n: 10, r: 13, b: 8, f: 12 };
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === "^") return { bytes: Buffer.from(out), exact: false };
    if (c !== "\\") { out.push(c.charCodeAt(0)); continue; }
    const next = raw[i + 1] ?? "";
    if (next in simple) { out.push(simple[next]); i++; continue; }
    if (next === "x" && /^[0-9a-fA-F]{2}$/.test(raw.slice(i + 2, i + 4))) { out.push(parseInt(raw.slice(i + 2, i + 4), 16)); i += 3; continue; }
    return { bytes: Buffer.from(out), exact: false };
  }
  return { bytes: Buffer.from(out), exact: true };
}

// Live hc terminal paths plus the working directory of every process this user owns, from one lsof enumeration.
function occupants(dirArg: string): string[] {
  const dir = realpathSync.native(dirArg);
  const unknown = (why: string) => new Stop(`Occupancy unknown: ${why}. Keep the tree and retry later.`, 3);
  const parse = (text: string, what: string) => { try { return JSON.parse(text) as unknown; } catch { throw unknown(`${what} returned invalid JSON`); } };
  const found: string[] = [];
  const ls = run("hc", ["ls", "--json"]);
  if (ls.code !== 0) throw unknown(`hc ls exited ${ls.code}: ${ls.err}`);
  const terminals = (parse(ls.out, "hc ls") as { terminals?: unknown }).terminals;
  if (!Array.isArray(terminals)) throw unknown("hc ls returned no terminal list");
  // The caller's own live terminal must be listed; a roster that omits it is incomplete.
  const self = process.env.HC_TERMINAL_ID;
  if (!self || !(terminals as { address?: unknown }[]).some((row) => row?.address === self)) throw unknown(`hc ls omits this caller's terminal ${self ?? "(HC_TERMINAL_ID unset)"}`);
  for (const row of terminals as { address?: unknown }[]) {
    const address = row?.address;
    if (typeof address !== "string" || !address) throw unknown("hc ls returned a terminal without an address");
    const got = run("hc", ["get", address, "--json"]);
    if (got.code !== 0) throw unknown(`hc get ${address} exited ${got.code}: ${got.err}`);
    const t = parse(got.out, `hc get ${address}`) as { name?: unknown; state?: unknown; cwd?: unknown; foreground?: { cwd?: unknown } | null };
    if (t.state === "finished") continue;
    if (t.state !== "live") throw unknown(`hc terminal ${address} has state ${JSON.stringify(t.state)}`);
    const paths = [t.cwd, t.foreground?.cwd];
    if (paths.some((path) => typeof path !== "string" || !isAbsolute(path))) throw unknown(`hc terminal ${address} has no absolute cwd and foreground cwd`);
    for (const path of paths as string[]) if (under(dir, canonical(path))) found.push(`terminal ${address} (${typeof t.name === "string" ? t.name : "unnamed"}) at ${path}`);
  }
  const uid = process.getuid?.();
  if (uid === undefined) throw unknown("no user id");
  const lsof = run("lsof", ["-a", "-u", String(uid), "-d", "cwd", "-Fpcn"], { ...process.env, LC_ALL: "C" });
  if (lsof.code !== 0) throw unknown(`lsof exited ${lsof.code}: ${lsof.err}`);
  const root = Buffer.from(`${dir}/`);
  let pid = "", command = "", name: string | undefined;
  const flush = () => {
    if (!pid) return;
    if (name === undefined) throw unknown(`no working directory for pid ${pid}`);
    const { bytes, exact } = lsofName(name);
    const path = Buffer.concat([bytes, Buffer.from("/")]);
    if (exact ? path.subarray(0, root.length).equals(root) : root.subarray(0, bytes.length).equals(bytes) || bytes.subarray(0, root.length).equals(root)) {
      if (!exact) throw unknown(`pid ${pid} (${command}) has an ambiguous working directory ${name}`);
      found.push(`pid ${pid} (${command}) at ${name}`);
    }
  };
  for (const line of lsof.raw.split("\n")) {
    if (line.startsWith("p")) { flush(); pid = line.slice(1); command = ""; name = undefined; }
    else if (line.startsWith("c")) command = line.slice(1);
    else if (line.startsWith("n")) name = line.slice(1);
  }
  flush();
  return found;
}

function readReceipt(file: string, sha: string): Receipt {
  const text = readFileSync(file, "utf8");
  if (createHash("sha256").update(text).digest("hex") !== sha) throw new Stop("Receipt does not match the sha256 from its creation output");
  const receipt = JSON.parse(text) as Receipt;
  if (receipt.version !== 1 || receipt.state !== "created" || receipt.addExit !== 0) throw new Stop("Not a successful creation receipt; this parent owns no tree from it");
  return receipt;
}

function check(receipt: Receipt, ignoredPreserved: boolean) {
  const who = parent();
  for (const key of ["session", "file", "terminal", "core"] as const) {
    if (who[key] !== receipt.parent[key]) throw new Stop(`Parent ${key} ${who[key]} differs from the creating parent's ${receipt.parent[key]}`);
  }
  const { root, admin, repo } = receipt;
  if (canonical(root) !== root || !exists(root)) throw new Stop(`${root} is gone or no longer canonical`);
  const tree = readTree(root);
  const listed = worktrees(repo).some((tree) => tree.path === root && tree.branch === receipt.branch);
  const mismatch = [tree.top !== root && "top level", tree.admin !== admin && "admin directory", tree.common !== receipt.common && "common directory",
    tree.branch !== receipt.branch && "branch", !listed && "worktree list entry", identity(root) !== receipt.rootId && "checkout identity", identity(admin) !== receipt.adminId && "admin identity"].filter(Boolean);
  if (mismatch.length) throw new Stop(`Not the tree this parent created (${mismatch.join(", ")}); keep it`);
  const found = occupants(root);
  if (found.length) throw new Stop(`Occupied; do not stop them for being there:\n${found.join("\n")}`, 2);
  for (const name of ["pawprint-writer.json", "pawprint-writer.lock"]) if (exists(`${admin}/${name}`)) throw new Stop(`${admin}/${name} exists; keep the tree`);
  // assume-unchanged (lowercase) or skip-worktree (S) hides tracked edits from status; leave the flags as they are.
  const flagged = git(["-C", root, "ls-files", "-v"]).split("\n").filter((line) => line && !line.startsWith("H "));
  if (flagged.length) throw new Stop(`Index flags hide tracked state:\n${flagged.slice(0, 20).join("\n")}`);
  const status = git(["-C", root, "-c", "status.showUntrackedFiles=all", "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"]);
  if (status) throw new Stop(`Not clean:\n${status}`);
  const ignored = git(["-C", root, "status", "--porcelain=v1", "--ignored=matching", "--untracked-files=all"]).split("\n").filter((line) => line.startsWith("!! "));
  if (ignored.length && !ignoredPreserved) throw new Stop(`Ignored files would be deleted; copy the needed ones out, verify by hash, then pass --ignored-preserved:\n${ignored.join("\n")}`);
}

function remove(receipt: Receipt) {
  const r = gitRun(["-C", receipt.repo, "-c", "status.showUntrackedFiles=all", "worktree", "remove", receipt.root]);
  console.log(`git worktree remove exit ${r.code}`);
  if (r.code !== 0) throw new Stop(`git worktree remove refused: ${r.err}. Keep and inspect the tree; never force it.`);
  if (exists(receipt.root) || worktrees(receipt.repo).some((tree) => tree.path === receipt.root)) throw new Stop(`${receipt.root} is still present after removal; inspect it`);
  console.log(`Removed ${receipt.root}; branch ${receipt.branch} kept.`);
}

function main(argv: string[]) {
  process.chdir("/");
  scrubGitEnv();
  const [command, ...args] = argv;
  if (command === "create" && args.length === 5) return create(args[0], args[1], args[2], args[3], args[4]);
  if (command === "occupants" && args.length === 1) {
    const found = occupants(args[0]);
    if (found.length) throw new Stop(`Occupied:\n${found.join("\n")}`, 2);
    return console.log("No occupants.");
  }
  if ((command === "check" || command === "remove") && (args.length === 2 || (args.length === 3 && args[2] === "--ignored-preserved"))) {
    const receipt = readReceipt(args[0], args[1]);
    check(receipt, args[2] === "--ignored-preserved");
    if (command === "check") return console.log(`All removal checks pass for ${receipt.root}.`);
    return remove(receipt);
  }
  throw new Stop("Usage: hc-worktree.ts create <repo> <branch> <path> <base> <receipt> | check|remove <receipt> <sha256> [--ignored-preserved] | occupants <dir>");
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(errorText(error));
  process.exitCode = error instanceof Stop ? error.code : 1;
}
