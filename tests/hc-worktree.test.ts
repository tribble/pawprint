// agent/configs/hc-worktree.ts: an hc parent's creation receipt and guarded removal, against real Git and lsof with a fake hc.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { git, mktmp } from "./fixture.ts";

const HELPER = new URL("../agent/configs/hc-worktree.ts", import.meta.url).pathname;

// t1 is the parent's terminal; its foreground process is this test, the helper's parent.
const FAKE_HC = `#!/usr/bin/env node
const [cmd, arg] = process.argv.slice(2);
const extra = JSON.parse(process.env.FAKE_HC_TERMS || "[]");
const say = (v) => process.stdout.write(JSON.stringify(v));
if (cmd === "server") say({ core: { id: process.env.FAKE_HC_CORE || "core-a" } });
else if (cmd === "ls") { if (process.env.FAKE_HC_LS === "fail") process.exit(5); if (process.env.FAKE_HC_LS === "empty") { say({}); process.exit(0); } say({ terminals: [...(process.env.FAKE_HC_NO_SELF ? [] : [{ address: "t1" }]), ...extra.map((t) => ({ address: t.address }))] }); }
else if (cmd === "get" && arg === "t1") say({ address: "t1", state: "live", cwd: "/", foreground: { pid: Number(process.env.FAKE_HC_PID), cwd: "/" } });
else if (cmd === "get") { const t = extra.find((x) => x.address === arg); if (!t) process.exit(3); say(t); }
else process.exit(9);
`;

function sandbox() {
  const dir = realpathSync.native(mktmp("hcw"));
  const bin = join(dir, "bin");
  spawnSync("mkdir", [bin]);
  writeFileSync(join(bin, "hc"), FAKE_HC);
  chmodSync(join(bin, "hc"), 0o755);
  const src = join(dir, "src");
  spawnSync("git", ["init", "-q", src]);
  writeFileSync(join(src, "f"), "a\n");
  writeFileSync(join(src, ".gitignore"), "*.log\n");
  git(src, "add", "f", ".gitignore");
  git(src, "commit", "-q", "-m", "init");
  git(src, "config", "status.showUntrackedFiles", "no"); // would hide untracked files from a plain non-force removal
  const sessionFile = join(dir, "parent.jsonl");
  writeFileSync(sessionFile, "");
  const env: Record<string, string> = { ...process.env as Record<string, string>, PATH: `${bin}:${process.env.PATH}`, PI_SESSION_ID: "parent-uuid", PI_SESSION_FILE: sessionFile, HC_TERMINAL_ID: "t1", FAKE_HC_PID: String(process.pid) };
  const run = (args: string[], extra: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, [HELPER, ...args], { encoding: "utf8", env: { ...env, ...extra } });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const tree = join(dir, "tree");
  const receipt = join(dir, "receipt.json");
  const create = (branch = "task", path = tree, receiptPath = receipt, extra: Record<string, string> = {}) => {
    const r = run(["create", src, branch, path, "HEAD", receiptPath], extra);
    return { ...r, sha: /sha256 ([0-9a-f]{64})/.exec(r.out)?.[1] ?? "" };
  };
  return { dir, bin, src, tree, receipt, run, create };
}

test("hc-worktree: one parent creates, checks and removes its own clean tree, keeping the branch", () => {
  const s = sandbox();
  const made = s.create();
  assert.equal(made.code, 0, made.out);
  const receipt = JSON.parse(readFileSync(s.receipt, "utf8"));
  assert.deepEqual([receipt.addExit, receipt.root, receipt.branch, receipt.parent.session, receipt.parent.terminal, receipt.parent.core], [0, s.tree, "refs/heads/task", "parent-uuid", "t1", "core-a"]);
  assert.match(receipt.rootId, /^\d+:\d+:\d+$/);
  writeFileSync(join(s.tree, "build.log"), "ignored\n");
  const unpreserved = s.run(["remove", s.receipt, made.sha]);
  assert.equal(unpreserved.code, 1);
  assert.match(unpreserved.out, /!! build\.log/);
  assert.equal(s.run(["check", s.receipt, made.sha, "--ignored-preserved"]).code, 0);
  const removed = s.run(["remove", s.receipt, made.sha, "--ignored-preserved"]);
  assert.equal(removed.code, 0, removed.out);
  assert.ok(!existsSync(s.tree));
  assert.ok(!git(s.src, "worktree", "list", "--porcelain").includes(s.tree));
  assert.equal(git(s.src, "branch", "--list", "task"), "task");
});

const state = (path: string) => (JSON.parse(readFileSync(path, "utf8")) as { state: string }).state;
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

test("hc-worktree: a slash branch with a flat receipt name succeeds end to end", () => {
  const s = sandbox();
  const tree = join(s.dir, "trees", "feat", "x");
  const receipt = join(s.dir, "parent.hc-receipt.feat-x.json");
  const made = s.create("feat/x", tree, receipt);
  assert.equal(made.code, 0, made.out);
  assert.equal(state(receipt), "created");
  assert.equal(git(tree, "symbolic-ref", "HEAD"), "refs/heads/feat/x");
  assert.equal(s.run(["remove", receipt, made.sha]).code, 0);
  assert.ok(!existsSync(tree));
  assert.equal(git(s.src, "branch", "--list", "feat/x"), "feat/x");
});

test("hc-worktree: an unusable receipt destination is refused before any checkout exists", () => {
  const s = sandbox();
  for (const receipt of [join(s.dir, "missing", "r.json"), join(s.src, "r.json"), join(s.tree, "r.json")]) {
    const r = s.create("task", s.tree, receipt);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /nothing was created/i);
    assert.ok(!existsSync(s.tree) && !existsSync(receipt));
    assert.equal(git(s.src, "branch", "--list", "task"), "");
  }
  writeFileSync(s.receipt, "someone else's\n");
  assert.equal(s.create().code, 1);
  assert.ok(!existsSync(s.tree));
  assert.equal(readFileSync(s.receipt, "utf8"), "someone else's\n");
});

test("hc-worktree: an existing path, a used branch or a failed add is never parent-owned and is left in place", () => {
  const s = sandbox();
  git(s.src, "worktree", "add", "-q", "-b", "human", s.tree); // a human's or competing creator's tree at the same path
  const duplicate = s.create();
  assert.equal(duplicate.code, 1, duplicate.out);
  assert.match(duplicate.out, /Cannot reserve .*EEXIST/);
  assert.equal(state(s.receipt), "refused");
  assert.ok(existsSync(join(s.tree, "f")));
  assert.equal(s.run(["remove", s.receipt, sha256(s.receipt)]).code, 1);
  assert.ok(existsSync(join(s.tree, "f")));
  const t = sandbox();
  git(t.src, "branch", "task");
  assert.equal(t.create().code, 1);
  assert.ok(!existsSync(t.receipt) && !existsSync(t.tree));
  // A failing checkout hook makes add exit nonzero after it created a linked checkout.
  const u = sandbox();
  writeFileSync(join(u.src, ".git/hooks/post-checkout"), "#!/bin/sh\nexit 7\n");
  chmodSync(join(u.src, ".git/hooks/post-checkout"), 0o755);
  const failed = u.create();
  assert.equal(failed.code, 1, failed.out);
  assert.match(failed.out, /git worktree add exit 7[\s\S]*owns nothing there/);
  assert.equal(state(u.receipt), "failed");
  assert.ok(existsSync(join(u.tree, "f")), "the partial tree is left for inspection");
  const refused = u.run(["remove", u.receipt, sha256(u.receipt)]);
  assert.equal(refused.code, 1);
  assert.match(refused.out, /Not a successful creation receipt/);
  assert.ok(existsSync(join(u.tree, "f")));
});

test("hc-worktree: another parent, a tampered receipt or a re-created tree at the same path is never removed", () => {
  const s = sandbox();
  const made = s.create();
  const otherFile = join(s.dir, "other.jsonl");
  writeFileSync(otherFile, "");
  const terminals = JSON.stringify([{ address: "t2", state: "live", cwd: "/", foreground: { pid: process.pid, cwd: "/" } }]);
  for (const env of [{ PI_SESSION_ID: "other" }, { PI_SESSION_FILE: otherFile }, { HC_TERMINAL_ID: "t2", FAKE_HC_TERMS: terminals }, { FAKE_HC_CORE: "core-b" }, { FAKE_HC_PID: "1" }] as Record<string, string>[]) {
    const r = s.run(["remove", s.receipt, made.sha], env);
    assert.equal(r.code, 1, `${JSON.stringify(env)}: ${r.out}`);
    assert.ok(existsSync(s.tree));
  }
  assert.equal(s.run(["remove", s.receipt, "f".repeat(64)]).code, 1);
  // A human removes and re-adds the same branch at the same path, reusing every Git name.
  git(s.src, "worktree", "remove", s.tree);
  git(s.src, "worktree", "add", "-q", s.tree, "task");
  const replaced = s.run(["remove", s.receipt, made.sha]);
  assert.equal(replaced.code, 1);
  assert.match(replaced.out, /checkout identity/);
  assert.ok(existsSync(join(s.tree, "f")));
});

test("hc-worktree: untracked files, flagged tracked edits and claims refuse removal without changing the checkout", () => {
  const s = sandbox();
  const made = s.create();
  writeFileSync(join(s.tree, "new"), "x\n");
  assert.match(s.run(["remove", s.receipt, made.sha]).out, /\?\? new/);
  spawnSync("rm", [join(s.tree, "new")]);
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    writeFileSync(join(s.tree, "f"), "edited\n");
    git(s.tree, "update-index", flag, "f");
    const before = git(s.tree, "ls-files", "-v", "f");
    const r = s.run(["remove", s.receipt, made.sha]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Index flags hide tracked state/);
    assert.equal(readFileSync(join(s.tree, "f"), "utf8"), "edited\n");
    assert.equal(git(s.tree, "ls-files", "-v", "f"), before, "flags are left as they were");
    git(s.tree, "update-index", `--no-${flag.slice(2)}`, "f");
    git(s.tree, "checkout", "--", "f");
  }
  // A staged edit in the real index, with an inherited alternate index that looks clean.
  writeFileSync(join(s.tree, "f"), "staged\n");
  git(s.tree, "add", "f");
  writeFileSync(join(s.tree, "f"), "a\n");
  const alternate = join(s.dir, "alternate.index");
  execFileSync("git", ["-C", s.src, "read-tree", "HEAD"], { env: { ...process.env, GIT_INDEX_FILE: alternate } });
  for (const env of [{ GIT_INDEX_FILE: alternate }, { GIT_INDEX_FILE: alternate, GIT_DIR: join(s.src, ".git"), GIT_WORK_TREE: s.src }] as Record<string, string>[]) {
    for (const command of ["check", "remove"]) {
      const r = s.run([command, s.receipt, made.sha], env);
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /MM f/);
    }
  }
  assert.equal(git(s.tree, "show", ":f"), "staged", "the staged edit survives");
  git(s.tree, "reset", "-q", "--", "f");
  const admin = git(s.tree, "rev-parse", "--absolute-git-dir");
  writeFileSync(join(admin, "pawprint-writer.json"), "{}");
  assert.match(s.run(["remove", s.receipt, made.sha]).out, /pawprint-writer\.json exists/);
  spawnSync("rm", [join(admin, "pawprint-writer.json")]);
  assert.equal(s.run(["check", s.receipt, made.sha]).code, 0);
});

test("hc-worktree: a live process or terminal in the tree blocks removal; an incomplete inventory is unknown", async () => {
  const s = sandbox();
  const made = s.create();
  const helper = spawn("sleep", ["30"], { cwd: join(s.tree), stdio: "ignore" });
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const occupied = s.run(["remove", s.receipt, made.sha]);
    assert.equal(occupied.code, 2, occupied.out);
    assert.match(occupied.out, new RegExp(`pid ${helper.pid} \\(sleep\\)`));
    assert.equal(helper.exitCode, null, "the occupant is never stopped");
  } finally {
    helper.kill();
    await new Promise((resolve) => helper.once("exit", resolve));
  }
  const shell = JSON.stringify([{ address: "t9", name: "shell", state: "live", cwd: "/", foreground: { pid: 1, cwd: join(s.tree, "sub") } }]);
  assert.equal(s.run(["occupants", s.tree], { FAKE_HC_TERMS: shell }).code, 2);
  assert.equal(s.run(["remove", s.receipt, made.sha], { FAKE_HC_LS: "fail" }).code, 3);
  for (const rows of [{ terminals: "none" }, [{ address: "t9", cwd: "/" }], [{ address: "t9", state: "live", cwd: "/" }], [{ address: "t9", state: "live", foreground: { cwd: "/" } }], [{ address: "t9", state: "paused", cwd: "/", foreground: { cwd: "/" } }]]) {
    const env: Record<string, string> = Array.isArray(rows) ? { FAKE_HC_TERMS: JSON.stringify(rows) } : { FAKE_HC_LS: "empty" };
    assert.equal(s.run(["occupants", s.tree], env).code, 3, JSON.stringify(rows));
  }
  writeFileSync(join(s.bin, "lsof"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(s.bin, "lsof"), 0o755);
  assert.equal(s.run(["occupants", s.tree]).code, 3);
  assert.ok(existsSync(join(s.tree, "f")));
});

test("hc-worktree: escaped working directories are matched exactly or refused as ambiguous", async () => {
  const s = sandbox();
  const outside = join(s.dir, "café-elsewhere");
  const dirs = { cafe: join(s.dir, "café"), tab: join(s.dir, "tab\tdir"), back: join(s.dir, "back\\slash"), caret: join(s.dir, "car^et"), plain: join(s.dir, "plain") };
  for (const dir of [outside, ...Object.values(dirs)]) mkdirSync(join(dir, "sub"), { recursive: true });
  const helpers = [spawn("sleep", ["30"], { cwd: outside, stdio: "ignore" })];
  const occupy = async (dir: string) => { const h = spawn("sleep", ["30"], { cwd: join(dir, "sub"), stdio: "ignore" }); helpers.push(h); await new Promise((resolve) => setTimeout(resolve, 200)); return h; };
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    for (const dir of [dirs.cafe, dirs.tab, dirs.plain]) assert.equal(s.run(["occupants", dir]).code, 0, `idle ${dir}, with an unrelated non-ASCII cwd elsewhere`);
    for (const dir of [dirs.cafe, dirs.tab, dirs.back]) {
      const h = await occupy(dir);
      for (const LC_ALL of ["C", "en_US.UTF-8"]) {
        const r = s.run(["occupants", dir], { LC_ALL });
        assert.equal(r.code, 2, `${dir} ${LC_ALL}: ${r.out}`);
        assert.match(r.out, new RegExp(`pid ${h.pid} \\(sleep\\)`));
      }
    }
    await occupy(dirs.caret);
    const caret = s.run(["occupants", dirs.caret]);
    assert.equal(caret.code, 3, caret.out);
    assert.match(caret.out, /ambiguous working directory/);
  } finally {
    for (const h of helpers) h.kill();
    await Promise.all(helpers.map((h) => h.exitCode === null ? new Promise((resolve) => h.once("exit", resolve)) : Promise.resolve()));
  }
});

test("hc-worktree: a roster that omits the caller's own live terminal is unknown, never empty", () => {
  const s = sandbox();
  const made = s.create();
  assert.equal(made.code, 0, made.out);
  const other = JSON.stringify([{ address: "t9", name: "other", state: "live", cwd: "/", foreground: { pid: 1, cwd: "/" } }]);
  for (const env of [{ FAKE_HC_NO_SELF: "1" }, { FAKE_HC_NO_SELF: "1", FAKE_HC_TERMS: other }] as Record<string, string>[]) {
    for (const args of [["occupants", s.tree], ["remove", s.receipt, made.sha]]) {
      const r = s.run(args, env);
      assert.equal(r.code, 3, `${JSON.stringify(env)} ${args[0]}: ${r.out}`);
      assert.match(r.out, /hc ls omits this caller's terminal t1/);
    }
  }
  assert.ok(existsSync(join(s.tree, "f")));
  assert.equal(s.run(["occupants", s.tree], { FAKE_HC_TERMS: other }).code, 0, "the same roster with the caller present is complete");
});

test("hc-worktree: a newline in a checkout path cannot hide it from receipt placement, identity or readback", () => {
  const s = sandbox();
  const human = join(s.dir, "human\nworktree list");
  git(s.src, "worktree", "add", "-q", "-b", "human", human);
  const inside = s.create("task", s.tree, join(human, "r.json"));
  assert.equal(inside.code, 1, inside.out);
  assert.match(inside.out, /is inside checkout/);
  assert.ok(!existsSync(s.tree) && !existsSync(join(human, "r.json")));
  const tree = join(s.dir, "line\nbreak ", "tree\n");
  const made = s.create("task", tree, s.receipt);
  assert.equal(made.code, 0, made.out);
  assert.equal(JSON.parse(readFileSync(s.receipt, "utf8")).root, tree);
  assert.equal(s.run(["check", s.receipt, made.sha]).code, 0);
  const removed = s.run(["remove", s.receipt, made.sha]);
  assert.equal(removed.code, 0, removed.out);
  assert.ok(!existsSync(tree));
  assert.ok(existsSync(join(human, "f")), "the human's tree stays");
});
