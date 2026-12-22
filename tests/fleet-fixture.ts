import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { afterEach } from "node:test";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { makeCtx, makePi } from "./harness.mjs";
import { git } from "./fixture.ts";

// Fleet fixtures live in one scratch root outside every repository, and Git discovery stops there,
// so no fixture can resolve to the enclosing checkout and receive its admission locks or claims.
// Policy fixtures and real-Git integration fixtures get separate subtrees; real Git runs only in the latter.
const ROOT = realpathSync.native(mkdtempSync(join(tmpdir(), "pawprint-fleet-")));
process.on("exit", () => rmSync(ROOT, { recursive: true, force: true }));
for (let at = ROOT; at !== dirname(at); at = dirname(at)) assert.ok(!existsSync(join(at, ".git")), `fleet scratch is inside a repository: ${at}`);
const POLICY = join(ROOT, "policy");
const REAL = join(ROOT, "real");
mkdirSync(POLICY);
mkdirSync(REAL);
// No inherited GIT_* redirection (repository, object store, config or overrides) reaches fixture setup or the launcher,
// and neither reads host global or system config, so host hooks, fsmonitor and similar settings cannot run.
for (const name of Object.keys(process.env)) if (name.startsWith("GIT_")) delete process.env[name];
const GLOBAL_CONFIG = join(ROOT, "gitconfig");
writeFileSync(GLOBAL_CONFIG, "", { flag: "wx" });
Object.assign(process.env, { GIT_CEILING_DIRECTORIES: [ROOT, POLICY, REAL].join(":"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: GLOBAL_CONFIG });
/** Scratch for policy cases; Git never runs here. */
export const fleetTmp = (prefix: string) => mkdtempSync(join(POLICY, `${prefix}-`));
/** Scratch for real-Git integration fixtures. */
export const realTmp = (prefix: string) => mkdtempSync(join(REAL, `${prefix}-`));
// The canonical existing directory for an absolute path inside root.
function contained(root: string, path: string | undefined) {
  if (!path || !isAbsolute(path) || !existsSync(path)) return undefined;
  const real = realpathSync.native(path);
  return real.startsWith(root + sep) && statSync(real).isDirectory() ? real : undefined;
}

export function fleetRepo() {
  const dir = realTmp("fleet");
  const source = join(dir, "source");
  mkdirSync(source, { recursive: true });
  git(source, "init", "-q", "-b", "main");
  assert.equal(git(source, "rev-parse", "--show-toplevel"), source);
  git(source, "config", "core.hooksPath", join(dir, "empty-hooks"));
  git(source, "config", "commit.gpgsign", "false");
  writeFileSync(join(source, "shared.txt"), "baseline\n");
  git(source, "add", "--", "shared.txt");
  git(source, "commit", "-q", "-m", "fixture");
  return { dir, source };
}

type GitResult = { code: number; stdout: string; stderr: string; killed: boolean };
type GitMode = "facts" | "real";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const trees = new Map<string, { key: string; common: string; branch: string }>();
const plainDirs = new Set<string>();
const unexpectedGit: string[] = [];
// Production may catch a rejected Git call, so every test in an importing file fails on any gap.
afterEach(() => assert.deepEqual(unexpectedGit.splice(0), [], "every Git call must be a recognized checkout fact or a contained real repository"));
const escape = (what: unknown) => {
  unexpectedGit.push(Array.isArray(what) ? what.map(String).join(" ") : String(what));
  return new Error(`Fleet fixture refused: ${unexpectedGit.at(-1)}`);
};
const result = (code: number, stdout: string, stderr = ""): GitResult => ({ code, stdout, stderr, killed: false });
const notRepo = () => result(128, "", "fatal: not a git repository (or any of the parent directories): .git\n");

// The launcher's exact Git argv. Order matters: facts answer READS by index.
const READS = [
  ["rev-parse", "--is-inside-work-tree"],
  ["rev-parse", "--show-toplevel"],
  ["rev-parse", "--absolute-git-dir"],
  ["rev-parse", "--path-format=absolute", "--git-common-dir"],
  ["branch", "--show-current"],
  ["rev-parse", "--verify", "HEAD^{commit}"],
];
const same = (a: string[], b: string[]) => a.length === b.length && a.every((arg, i) => arg === b[i]);
const isBaseRead = (c: string[]) => c.length === 4 && same(c.slice(0, 3), ["rev-parse", "--verify", "--end-of-options"]) && /^[^-].*\^\{commit\}$/.test(c[3]);
// The launcher's add into the destination it just reserved: an existing, empty, canonical directory in root.
function reservedAdd(root: string, c: string[]) {
  const [verb, sub, b, branch, path, commit, ...rest] = c;
  if (verb !== "worktree" || sub !== "add" || b !== "-b" || rest.length || !branch || branch.startsWith("-") || !/^[0-9a-f]{40}$/.test(commit ?? "")) return undefined;
  const dir = contained(root, path);
  return dir === path && readdirSync(dir).length === 0 ? { branch, path: dir, commit } : undefined;
}

// The nearest registered checkout or plain directory at or above a path, as Git discovery would find it.
// A checkout whose admin or common dir no longer resolves to itself inside policy/ has no facts.
function factAt(path: string) {
  for (let at = path; ; at = dirname(at)) {
    if (plainDirs.has(at)) return "plain";
    const tree = trees.get(at);
    if (tree) return contained(POLICY, tree.key) === tree.key && contained(POLICY, tree.common) === tree.common ? { root: at, ...tree } : undefined;
    if (at === dirname(at)) return undefined;
  }
}

function factsAnswer([flag, cwd, ...command]: string[]) {
  const dir = flag === "-C" ? contained(POLICY, cwd) : undefined;
  const fact = dir && factAt(dir);
  if (!fact) return undefined;
  if (fact === "plain") return same(command, READS[0]) || same(command, READS[2]) ? notRepo() : undefined;
  const read = READS.findIndex((argv) => same(command, argv));
  if (read >= 0) return result(0, `${["true", fact.root, fact.key, fact.common, fact.branch, COMMIT][read]}\n`);
  if (isBaseRead(command) && command[3] === "HEAD^{commit}") return result(0, `${COMMIT}\n`);
  const add = reservedAdd(POLICY, command);
  if (add?.commit !== COMMIT) return undefined;
  register(add.path, fleetTmp("git-admin"), fact.common, add.branch);
  return result(0, "");
}

const spawnGit = (args: string[]): GitResult => {
  const r = spawnSync("git", args, { encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr, killed: r.signal !== null };
};
// Before Git looks up objects or adds a worktree, the admin, common and common/worktrees dirs must resolve inside real/,
// so a redirected gitfile cannot lazy-fetch or write outside scratch.
function containedRepository(dir: string) {
  const r = spawnGit(["-C", dir, "rev-parse", "--absolute-git-dir", "--path-format=absolute", "--git-common-dir"]);
  const [key, common, end] = r.code === 0 ? r.stdout.split("\n") : [];
  const shared = end === "" && contained(REAL, key) ? contained(REAL, common) : undefined;
  return !!shared && (!lstatSync(join(shared, "worktrees"), { throwIfNoEntry: false }) || !!contained(REAL, join(shared, "worktrees")));
}

function realAnswer(args: string[]) {
  const [flag, cwd, ...command] = args;
  const dir = flag === "-C" ? contained(REAL, cwd) : undefined;
  if (!dir) return undefined;
  const lookup = !!reservedAdd(REAL, command) || same(command, READS[5]) || isBaseRead(command);
  if (lookup ? !containedRepository(dir) : !READS.slice(0, 5).some((argv) => same(command, argv))) return undefined;
  const r = spawnGit(args);
  // Identities Git returns, including through a gitfile, must stay in the real subtree before production acts on them.
  const identity = READS.slice(1, 4).some((argv) => same(command, argv));
  return r.code === 0 && identity && !contained(REAL, r.stdout.trim()) ? undefined : r;
}

/** Answers only the launcher's exact argv; anything else, malformed or unresolvable is recorded before it can escape. */
function gitAdapter(mode: GitMode) {
  return (args: unknown): Promise<GitResult> => {
    let answered: GitResult | undefined;
    try {
      if (Array.isArray(args) && args.every((arg) => typeof arg === "string")) answered = (mode === "real" ? realAnswer : factsAnswer)(args);
    } catch { /* recorded below */ }
    return answered ? Promise.resolve(answered) : Promise.reject(escape(args));
  };
}
/** Controlled checkout facts at the pi.exec boundary; Git never runs. */
export const fleetGit = gitAdapter("facts");

/** Production records git-requested just before reserving the destination; that path must be canonical in the mode's subtree. */
export function guardWorktreeRequests(pi: { appendEntry: (type: string, data: unknown) => void }, mode: GitMode = "facts") {
  const append = pi.appendEntry.bind(pi);
  pi.appendEntry = (type: string, data: unknown) => {
    const { phase, cwd } = (data ?? {}) as { phase?: unknown; cwd?: unknown };
    if (type === "fleet-launch" && phase === "git-requested") {
      const parent = typeof cwd === "string" ? contained(mode === "real" ? REAL : POLICY, dirname(cwd)) : undefined;
      if (!parent || join(parent, basename(cwd as string)) !== cwd) throw escape(["git-requested", cwd]);
    }
    append(type, data);
  };
}

// Admin and common dirs are fresh policy/ temp dirs, never paths derived from a checkout.
function register(root: string, key: string, common: string, branch: string) {
  // The parent must already be canonical inside policy/ before any mkdir, so a symlinked parent cannot receive the child.
  assert.equal(join(contained(POLICY, dirname(root)) ?? "", basename(root)), root, `fact checkout escapes policy/: ${root}`);
  if (!lstatSync(root, { throwIfNoEntry: false })) mkdirSync(root);
  assert.equal(contained(POLICY, root), root, `fact checkout escapes policy/: ${root}`);
  trees.set(root, { key, common, branch });
  return root;
}

/** A plain-directory repository: a primary checkout plus linked trees whose Git dirs are real directories. */
export function checkoutFacts() {
  const dir = fleetTmp("facts");
  const common = fleetTmp("git-common");
  const source = register(join(dir, "source"), common, common, "main");
  return { dir, source, common, linked: (name = "existing") => register(join(dir, name), fleetTmp("git-admin"), common, name) };
}
export function gitKey(path: string) {
  const fact = factAt(realpathSync.native(path));
  return fact && fact !== "plain" ? fact.key : assert.fail(`no checkout fact for ${path}`);
}
/** A directory Git reports as outside any repository, including a linked tree whose metadata vanished. */
export function plainDir(path = fleetTmp("plain")) {
  const dir = contained(POLICY, path) ?? assert.fail(`plain directory must already exist in policy/: ${path}`);
  trees.delete(dir);
  plainDirs.add(dir);
  return path;
}

/** Git answers come from checkoutFacts/plainDir unless an integration case explicitly asks for contained real Git. */
export function fleetParent(cwd: string, sessionId = "fleet-owner", gitMode: GitMode = "facts") {
  const git = gitAdapter(gitMode);
  const roster: Record<string, unknown>[] = [{ name: "parent", pane_id: "wT:p1", workspace_id: "wT", cwd }];
  const workspaces: Record<string, unknown>[] = [];
  let childId: string | undefined;
  const children = fleetTmp("native-children");
  let childFile = "";
  let childCwd = cwd;
  let childWorkspace = "wT";
  let childPane = "wT:p2";
  const pi = makePi({ execImpl: async (cmd: string, args: string[]) => {
    if (cmd === "git") return git(args);
    let result: unknown = {};
    if (args[0] === "tab") {
      childCwd = args[args.indexOf("--cwd") + 1];
      childWorkspace = args[args.indexOf("--workspace") + 1];
      let index = 2;
      while (roster.some((agent) => agent.pane_id === `${childWorkspace}:p${index}`)) index++;
      childPane = `${childWorkspace}:p${index}`;
      result = { root_pane: { pane_id: childPane } };
    }
    else if (args[0] === "workspace" && args[1] === "list") result = { workspaces };
    else if (args[1] === "list") result = { agents: roster };
    else if (args[1] === "start") {
      childId = args[args.indexOf("--session-id") + 1];
      childFile = join(children, `2026-01-01T00-00-00-000Z_${childId}.jsonl`);
      roster.push({ name: args[2], pane_id: childPane, workspace_id: childWorkspace, cwd: childCwd, agent_status: "working", agent_session: { kind: "path", value: childFile } });
    }
    else if (args[1] === "get") result = { agent: { pane_id: childPane, agent_session: { kind: "path", value: childFile } } };
    else if (args[1] === "prompt") writeFileSync(childFile, JSON.stringify({ type: "session", id: childId, cwd: realpathSync.native(childCwd) }) + "\n");
    else if (args[0] === "pane") result = { process_info: { pane_id: "wT:p2", shell_pid: 123, foreground_processes: [{ name: "zsh", pid: 123 }] } };
    return { code: 0, stdout: JSON.stringify({ result }), stderr: "", killed: false };
  } });
  const sessionFile = join(fleetTmp("fleet-parent"), `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
  writeFileSync(sessionFile, JSON.stringify({ type: "session", id: sessionId, cwd }) + "\n");
  roster[0].agent_session = { kind: "path", value: sessionFile };
  guardWorktreeRequests(pi, gitMode);
  const append = pi.appendEntry.bind(pi);
  const timestamps: string[] = [];
  pi.appendEntry = (type: string, data: unknown) => {
    append(type, data);
    timestamps.push(new Date().toISOString());
    appendFileSync(sessionFile, JSON.stringify({ type: "custom", customType: type, data }) + "\n");
  };
  const ctx = makeCtx({ cwd, sessionId, sessionFile });
  ctx.sessionManager.getEntries = () => pi.state.entries.map((e: { type: string; data: unknown }, i: number) => ({
    type: "custom", customType: e.type, data: e.data, timestamp: timestamps[i],
  }));
  return { pi, ctx, roster, workspaces };
}
