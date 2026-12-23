// agent/configs/hc-worktree.ts: an hc parent's creation receipt and guarded removal, against real Git.
// hc and lsof answer from recorded replies; one test removes a tree under the real lsof and a real process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { git, manifest, manifestDiff, mktmp, REPO } from "./fixture.ts";

// No inherited GIT_* redirection or host config reaches fixture Git or the helper, and discovery stops below this checkout.
for (const name of Object.keys(process.env)) if (name.startsWith("GIT_")) delete process.env[name];
Object.assign(process.env, { GIT_CEILING_DIRECTORIES: REPO, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });

const HELPER = new URL("../agent/configs/hc-worktree.ts", import.meta.url).pathname;

// Replies are files named by the exact command line, so a call this suite did not record fails.
// Recorded arguments have no whitespace or slash; refusing those keeps ["ls --json"] from passing as ["ls", "--json"].
const REPLY = `for arg; do case $arg in "" | *[[:space:]/]*) exit 9 ;; esac; done
exec cat "\${0%/*}/../replies/\${0##*/} $*"\n`;
const LSOF = `lsof -a -u ${process.getuid?.()} -d cwd -Fpcn`;

// Above every platform's pid limit: a helper that signalled a recorded occupant would reach no process.
const NO_PID = 2 ** 31 - 1;

type Row = { address: string; [field: string]: unknown };
// The parent's terminal; its foreground process is this test, the helper's parent.
const SELF: Row = { address: "t1", state: "live", cwd: "/", foreground: { pid: process.pid, cwd: "/" } };
const ELSEWHERE: Row = { address: "t9", name: "shell", state: "live", cwd: "/", foreground: { pid: NO_PID, cwd: "/" } };

function sandbox() {
  const dir = realpathSync.native(mktmp("hcw"));
  const bin = join(dir, "bin");
  for (const name of ["bin", "replies"]) mkdirSync(join(dir, name));
  for (const [name, guard] of [["hc", ""], ["lsof", `[ "$LC_ALL" = C ] || exit 9\n`]]) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${guard}${REPLY}`);
    chmodSync(join(bin, name), 0o755);
  }
  const reply = (command: string, text: string) => writeFileSync(join(dir, "replies", command), text);
  const core = (id: string) => reply("hc server status --json", JSON.stringify({ core: { id } }));
  const terminals = (...rows: Row[]) => {
    reply("hc ls --json", JSON.stringify({ terminals: rows.map(({ address }) => ({ address })) }));
    for (const row of rows) reply(`hc get ${row.address} --json`, JSON.stringify(row));
  };
  core("core-a");
  terminals(SELF, ELSEWHERE);
  reply(LSOF, `p${NO_PID}\ncsleep\nfcwd\nn/\n`);

  const src = join(dir, "src");
  git(dir, "init", "-q", "--template=", src); // no host template hooks
  writeFileSync(join(src, "f"), "a\n");
  writeFileSync(join(src, ".gitignore"), "*.log\n");
  git(src, "add", "f", ".gitignore");
  git(src, "commit", "-q", "-m", "init");
  git(src, "config", "status.showUntrackedFiles", "no"); // would hide untracked files from a plain non-force removal
  const sessionFile = join(dir, "parent.jsonl");
  writeFileSync(sessionFile, "");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, LC_ALL: "en_US.UTF-8", PI_SESSION_ID: "parent-uuid", PI_SESSION_FILE: sessionFile, HC_TERMINAL_ID: "t1" };
  const run = (args: string[], extra: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, [HELPER, ...args], { encoding: "utf8", env: { ...env, ...extra } });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const tree = join(dir, "tree");
  const receipt = join(dir, "receipt.json");
  const createArgs = (branch = "task", path = tree, receiptPath = receipt) => ["create", src, branch, path, "HEAD", receiptPath];
  /** A created tree; returns the arguments that remove it. */
  const create = (...args: Parameters<typeof createArgs>) => {
    const r = run(createArgs(...args));
    assert.equal(r.code, 0, r.out);
    return ["remove", args[2] ?? receipt, /sha256 ([0-9a-f]{64})/.exec(r.out)?.[1] ?? ""];
  };
  /** Refused for this reason, with every file in the sandbox (checkouts, indexes, refs, receipts) unchanged. */
  const refused = (args: string[], reason: RegExp, { code = 1, env: extra = {} }: { code?: number; env?: Record<string, string> } = {}) => {
    const before = manifest(dir);
    const r = run(args, extra);
    assert.match(r.out, reason);
    assert.equal(r.code, code, r.out);
    assert.deepEqual(manifestDiff(before, manifest(dir)), [], `changed by a refusal: ${r.out}`);
  };
  return { dir, bin, src, tree, receipt, core, terminals, reply, run, createArgs, create, refused };
}

test("hc-worktree: one parent creates, checks and removes its own clean tree, keeping the slash branch", () => {
  const s = sandbox();
  const tree = join(s.dir, "trees", "feat", "x");
  const remove = s.create("feat/x", tree);
  const receipt = JSON.parse(readFileSync(s.receipt, "utf8"));
  assert.deepEqual([receipt.state, receipt.addExit, receipt.root, receipt.branch, receipt.parent.session, receipt.parent.terminal, receipt.parent.core], ["created", 0, tree, "refs/heads/feat/x", "parent-uuid", "t1", "core-a"]);
  assert.match(receipt.rootId, /^\d+:\d+:\d+$/);
  assert.equal(git(tree, "symbolic-ref", "HEAD"), "refs/heads/feat/x");
  writeFileSync(join(tree, "build.log"), "ignored\n");
  s.refused(remove, /!! build\.log/);
  const checked = s.run(["check", ...remove.slice(1), "--ignored-preserved"]);
  assert.equal(checked.code, 0, checked.out);
  const removed = s.run([...remove, "--ignored-preserved"]);
  assert.equal(removed.code, 0, removed.out);
  assert.ok(!existsSync(tree));
  assert.ok(!git(s.src, "worktree", "list", "--porcelain").includes(tree));
  assert.equal(git(s.src, "branch", "--list", "feat/x"), "feat/x");
});

test("hc-worktree: a real process in an oddly named tree blocks removal and is left running", async () => {
  const s = sandbox();
  rmSync(join(s.bin, "lsof")); // the system lsof answers, escaping this path
  const human = join(s.dir, "human\nworktree list"); // splits a line-based worktree-list reader
  git(s.src, "worktree", "add", "-q", "-b", "human", human);
  const tree = join(s.dir, "line\nbreak ", "café\tback\\slash\n");
  const remove = s.create("task", tree);
  assert.equal(JSON.parse(readFileSync(s.receipt, "utf8")).root, tree);
  const occupant = spawn("cat", { cwd: tree, stdio: ["pipe", "ignore", "ignore"] }); // exits 0 only when this test closes its stdin
  const exited = once(occupant, "exit");
  try {
    s.refused(remove, new RegExp(`pid ${occupant.pid} \\(cat\\)`), { code: 2 });
  } finally {
    occupant.stdin.end();
    await exited;
  }
  assert.deepEqual(await exited, [0, null], "the helper never signalled the occupant");
  const removed = s.run(remove);
  assert.equal(removed.code, 0, removed.out);
  assert.ok(!existsSync(tree));
  assert.ok(existsSync(join(human, "f")), "the human's tree stays");
});

test("hc-worktree: an unusable receipt destination is refused before any checkout exists", () => {
  const s = sandbox();
  const human = join(s.dir, "human\nworktree list");
  git(s.src, "worktree", "add", "-q", "-b", "human", human);
  writeFileSync(s.receipt, "someone else's\n");
  for (const [receipt, reason] of [
    [join(s.dir, "missing", "r.json"), /directory is unusable[\s\S]*nothing was created/],
    [join(s.src, "r.json"), /is inside checkout[\s\S]*Nothing was created/],
    [join(human, "r.json"), /is inside checkout[\s\S]*Nothing was created/],
    [s.receipt, /Cannot reserve receipt .*EEXIST.*nothing was created/],
  ] as const) {
    s.refused(s.createArgs("task", s.tree, receipt), reason);
    assert.ok(!existsSync(s.tree));
  }
  mkdirSync(s.tree); // someone's directory at the target path never gets the receipt
  s.refused(s.createArgs("task", s.tree, join(s.tree, "r.json")), /is inside checkout[\s\S]*Nothing was created/);
});

test("hc-worktree: an existing path, a used branch or a failed add is never parent-owned and is left in place", () => {
  const s = sandbox();
  const receipt = () => JSON.parse(readFileSync(s.receipt, "utf8")) as { state: string };
  const unowned = () => s.refused(["remove", s.receipt, createHash("sha256").update(readFileSync(s.receipt)).digest("hex")], /Not a successful creation receipt/);
  git(s.src, "worktree", "add", "-q", "-b", "human", s.tree); // a human's or competing creator's tree at the same path
  s.refused(s.createArgs("human", join(s.dir, "other")), /Branch human exists/);
  assert.ok(!existsSync(join(s.dir, "other")));
  const before = manifest(s.dir);
  const duplicate = s.run(s.createArgs());
  assert.equal(duplicate.code, 1, duplicate.out);
  assert.match(duplicate.out, /Cannot reserve .*EEXIST/);
  assert.equal(receipt().state, "refused");
  assert.deepEqual(manifestDiff(before, manifest(s.dir)), ["receipt.json"]);
  unowned();
  // A failing checkout hook makes add exit nonzero after it created a linked checkout.
  rmSync(s.receipt);
  mkdirSync(join(s.src, ".git/hooks"));
  writeFileSync(join(s.src, ".git/hooks/post-checkout"), "#!/bin/sh\nexit 7\n");
  chmodSync(join(s.src, ".git/hooks/post-checkout"), 0o755);
  const partial = join(s.dir, "partial");
  const failed = s.run(s.createArgs("task", partial));
  assert.equal(failed.code, 1, failed.out);
  assert.match(failed.out, /git worktree add exit 7[\s\S]*owns nothing there/);
  assert.equal(receipt().state, "failed");
  assert.ok(existsSync(join(partial, "f")), "the partial tree is left for inspection");
  unowned();
});

test("hc-worktree: another parent, a tampered receipt or a re-created tree at the same path is never removed", () => {
  const s = sandbox();
  const remove = s.create();
  const otherFile = join(s.dir, "other.jsonl");
  writeFileSync(otherFile, "");
  s.refused(remove, /Parent session other differs/, { env: { PI_SESSION_ID: "other" } });
  s.refused(remove, /Parent file .*other\.jsonl differs/, { env: { PI_SESSION_FILE: otherFile } });
  s.terminals(SELF, { ...SELF, address: "t2" });
  s.refused(remove, /Parent terminal t2 differs/, { env: { HC_TERMINAL_ID: "t2" } });
  s.core("core-b");
  s.refused(remove, /Parent core core-b differs/);
  s.core("core-a");
  s.terminals({ ...SELF, foreground: { pid: NO_PID, cwd: "/" } });
  s.refused(remove, /foreground process is not this parent Pi/);
  s.terminals(SELF);
  s.refused(["remove", s.receipt, "f".repeat(64)], /does not match the sha256/);
  // A human removes and re-adds the same branch at the same path, reusing every Git name.
  git(s.src, "worktree", "remove", s.tree);
  git(s.src, "worktree", "add", "-q", s.tree, "task");
  s.refused(remove, /checkout identity/);
});

test("hc-worktree: untracked files, flagged tracked edits, staged edits and claims refuse removal without changing the checkout", () => {
  const s = sandbox();
  const remove = s.create();
  const admin = git(s.tree, "rev-parse", "--absolute-git-dir");
  const alternate = join(s.dir, "alternate.index");
  cpSync(join(admin, "index"), alternate);

  writeFileSync(join(s.tree, "new"), "x\n");
  s.refused(remove, /\?\? new/);
  rmSync(join(s.tree, "new"));

  for (const [flag, listed] of [["assume-unchanged", "h f"], ["skip-worktree", "S f"]]) {
    writeFileSync(join(s.tree, "f"), "edited\n");
    git(s.tree, "update-index", `--${flag}`, "f");
    s.refused(remove, new RegExp(`Index flags hide tracked state:\n${listed}`));
    git(s.tree, "update-index", `--no-${flag}`, "f");
    git(s.tree, "checkout", "--", "f");
  }

  // A staged edit in the real index, with inherited variables pointing at a clean index, alone or with another checkout.
  writeFileSync(join(s.tree, "f"), "staged\n");
  git(s.tree, "add", "f");
  writeFileSync(join(s.tree, "f"), "a\n");
  s.refused(["check", ...remove.slice(1)], /MM f/, { env: { GIT_INDEX_FILE: alternate } });
  s.refused(remove, /MM f/, { env: { GIT_INDEX_FILE: alternate, GIT_DIR: join(s.src, ".git"), GIT_WORK_TREE: s.src } });
  git(s.tree, "reset", "-q", "--", "f");

  writeFileSync(join(admin, "pawprint-writer.json"), "{}");
  s.refused(remove, /pawprint-writer\.json exists/);
  rmSync(join(admin, "pawprint-writer.json"));

  // Now every check passes, and Git itself refuses: without --force it never removes a tree with submodules.
  mkdirSync(join(admin, "modules"));
  s.refused(remove, /git worktree remove refused/);
});

test("hc-worktree: a terminal in the tree blocks removal; an incomplete inventory is unknown, never empty", () => {
  const s = sandbox();
  const remove = s.create();
  s.terminals(SELF, { ...ELSEWHERE, foreground: { pid: NO_PID, cwd: join(s.tree, "sub") } });
  s.refused(remove, /terminal t9 \(shell\) at/, { code: 2 });
  for (const roster of [[], [ELSEWHERE]]) {
    s.terminals(...roster);
    s.refused(remove, /hc ls omits this caller's terminal t1/, { code: 3 });
  }
  const unknown = (reason: RegExp) => s.refused(["occupants", s.tree], reason, { code: 3 });
  s.reply("hc ls --json", "{}");
  unknown(/hc ls returned no terminal list/);
  for (const [fields, reason] of [
    [{ cwd: "/" }, /t9 has state undefined/],
    [{ state: "paused", cwd: "/", foreground: { cwd: "/" } }, /t9 has state "paused"/],
    [{ state: "live", cwd: "/" }, /t9 has no absolute cwd and foreground cwd/],
    [{ state: "live", foreground: { cwd: "/" } }, /t9 has no absolute cwd and foreground cwd/],
  ] as const) {
    s.terminals(SELF, { address: "t9", ...fields });
    unknown(reason);
  }
  s.terminals(SELF);
  rmSync(join(s.dir, "replies", LSOF));
  unknown(/lsof exited 1/);
  rmSync(join(s.dir, "replies", "hc ls --json"));
  s.refused(remove, /hc ls exited 1/, { code: 3 });
});

test("hc-worktree: escaped working directories are matched exactly or refused as ambiguous", () => {
  const s = sandbox();
  const odd = join(s.dir, "café\tback\\slash");
  const caret = join(s.dir, "car^et");
  for (const dir of [odd, caret]) mkdirSync(dir);
  // As the system lsof prints these paths under LC_ALL=C.
  const escaped = `${s.dir}/caf\\xc3\\xa9\\tback\\\\slash`;
  const sibling = `p${NO_PID - 1}\ncsleep\nfcwd\nn${escaped}-elsewhere/sub\n`;
  s.reply(LSOF, sibling);
  assert.deepEqual(s.run(["occupants", odd]), { code: 0, out: "No occupants.\n" });
  s.reply(LSOF, `p${NO_PID}\ncsleep\nfcwd\nn${escaped}/sub\n${sibling}`);
  assert.deepEqual(s.run(["occupants", odd]), { code: 2, out: `Occupied:\npid ${NO_PID} (sleep) at ${escaped}/sub\n` });
  s.reply(LSOF, `p${NO_PID}\ncsleep\nfcwd\nn${caret}/sub\n`);
  s.refused(["occupants", caret], /pid \d+ \(sleep\) has an ambiguous working directory/, { code: 3 });
});
