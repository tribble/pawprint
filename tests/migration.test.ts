// migration.test.ts — retiring the live worktree is a METADATA-ONLY rename of
// the .git gitfile, exercised here on synthetic locked worktrees of small
// repos (never ~/.pi). The shell blocks below are the exact commands README.md
// ("Retiring the worktree") documents for the parent; the first test compares
// the two as text, so nothing is ever executed from the README.
// Every block starts with set -e and each precondition is its own simple
// command, so a failed check stops the sequence before the mv.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { REPO, git, manifest, mktmp } from "./fixture.ts";

// Every git call below inherits process.env: an inherited GIT_DIR or GIT_WORK_TREE outranks `git -C`.
for (const name of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).trim().split("\n")) delete process.env[name];

// --- the documented commands (README.md "Retiring the worktree") ------------
const MIGRATE = `set -e
[ -f "$LIVE/.git" ]
[ ! -L "$LIVE/.git" ]
[ "$(git -C "$LIVE" rev-parse --path-format=absolute --git-common-dir)" = "$(git -C "$CLONE" rev-parse --path-format=absolute --git-common-dir)" ]
git -C "$CLONE" worktree list --porcelain | grep -A3 "^worktree $LIVE$" | grep -q '^locked '
[ ! -e "$LIVE/.git-pawprint-retired" ]
[ ! -L "$LIVE/.git-pawprint-retired" ]
mv "$LIVE/.git" "$LIVE/.git-pawprint-retired"
if git -C "$LIVE" status >/dev/null 2>&1; then echo "unexpected: still a repo — stop"; exit 1; fi
`;

const ROLLBACK = `set -e
[ -f "$LIVE/.git-pawprint-retired" ]
[ ! -L "$LIVE/.git-pawprint-retired" ]
[ ! -e "$LIVE/.git" ]
[ ! -L "$LIVE/.git" ]
mv "$LIVE/.git-pawprint-retired" "$LIVE/.git"
git -C "$LIVE" status --porcelain
`;

const UNLOCK = `set -e
git -C "$CLONE" worktree unlock "$LIVE"
git -C "$CLONE" worktree prune --dry-run --verbose --expire now
`;

const PRUNE = `set -e
git -C "$CLONE" worktree prune --verbose --expire now
git -C "$CLONE" switch main
test "$(git -C "$CLONE" symbolic-ref --quiet HEAD)" = refs/heads/main
`;

// Routine source refresh requires the base checkout attached to main.
const REFRESH = `set -e
test "$(git -C "$CLONE" symbolic-ref --quiet HEAD)" = refs/heads/main
git -C "$CLONE" fetch origin main
git -C "$CLONE" merge --ff-only FETCH_HEAD
`;
// The README's refresh block goes on to apply; the tests put a marker file there instead.
const APPLY = `"$CLONE"/setup.sh --apply
cd "$CLONE" && scripts/validate.sh
`;
// ---------------------------------------------------------------------------

test("README documents exactly the commands tested here", () => {
  const section = readFileSync(join(REPO, "README.md"), "utf8").split(/^## /m).find((s) => s.startsWith("Retiring the worktree\n"))!;
  const blocks = [...section.matchAll(/^```sh\n(set -e\n[^]*?)^```$/gm)].map((m) => m[1]!.replace(/[ \t]+#.*$/gm, ""));
  assert.deepEqual(blocks, [MIGRATE, ROLLBACK, UNLOCK, PRUNE, REFRESH + APPLY]);
});

const runBlock = (block: string, live: string, clone: string) =>
  spawnSync("bash", ["-c", block], {
    encoding: "utf8",
    // the synthetic live dir sits INSIDE this checkout: without a ceiling git
    // would discover the checkout's own .git above it once the gitfile is gone
    env: { ...process.env, LIVE: live, CLONE: clone, GIT_CEILING_DIRECTORIES: dirname(live) },
  });

function smallRepo() {
  const repo = join(mktmp("mig"), "repo");
  mkdirSync(join(repo, "agent"), { recursive: true });
  writeFileSync(join(repo, "agent", "AGENTS.md"), "v1\n");
  writeFileSync(join(repo, "agent", "settings.json"), "{}\n");
  git(repo, "init", "-q", "-b", "main");
  commit(repo, "fixture");
  return repo;
}
function commit(repo: string, message: string) {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--no-verify", "-m", message);
}

function linkedLive() {
  // Historical layout before retirement, not today's plain ~/.pi directory:
  // main in the locked live worktree, source clone detached.
  const repo = smallRepo();
  git(repo, "switch", "-q", "--detach");
  const live = join(mktmp("mig"), "pi");
  git(repo, "worktree", "add", "-q", "--lock", "--reason", "live pi config", live, "main");
  writeFileSync(join(live, "agent", "auth.json"), JSON.stringify({ synthetic: "SENTINEL" }));
  mkdirSync(join(live, "agent", "sessions"));
  writeFileSync(join(live, "agent", "sessions", "s.jsonl"), "{}\n");
  writeFileSync(join(live, "agent", "settings.json"), JSON.stringify({ lastChangelogVersion: "999.0.0" })); // the runtime stamp pi wrote
  return { repo, live };
}

test("migration block: guarded rename aside → plain dir, files untouched, locked entry kept; rollback block → worktree again", () => {
  const { repo, live } = linkedLive();
  const files = manifest(join(live, "agent"));
  const status = git(live, "status", "--porcelain");

  const mig = runBlock(MIGRATE, live, repo);
  assert.equal(mig.status, 0, mig.stderr);
  assert.ok(!existsSync(join(live, ".git")), "gitfile retired");
  assert.ok(lstatSync(join(live, ".git-pawprint-retired")).isFile(), "retired pointer kept");
  assert.deepEqual(manifest(join(live, "agent")), files, "credentials, sessions and the runtime stamp untouched");

  // the worktree is LOCKED: its admin entry survives even an explicit prune,
  // so rollback never needs a repair
  git(repo, "worktree", "prune", "-v");
  assert.ok(git(repo, "worktree", "list", "--porcelain").includes(`worktree ${live}\n`), "admin entry kept");

  const back = runBlock(ROLLBACK, live, repo);
  assert.equal(back.status, 0, back.stderr);
  assert.equal(git(live, "branch", "--show-current"), "main");
  assert.equal(git(live, "status", "--porcelain"), status, "the same uncommitted diff as before");
});

test("migration preconditions stop the sequence before the mv", () => {
  const { repo, live } = linkedLive();
  const retired = join(live, ".git-pawprint-retired");
  const pointer = readFileSync(join(live, ".git"), "utf8");
  const refuses = (why: string, clone = repo) => {
    assert.notEqual(runBlock(MIGRATE, live, clone).status, 0, why);
    assert.equal(readFileSync(join(live, ".git"), "utf8"), pointer, `${why}: gitfile never moved`);
  };
  mkdirSync(retired);
  refuses("rename target exists as a directory");
  assert.deepEqual(readdirSync(retired), [], "target untouched");
  rmdirSync(retired);

  symlinkSync(join(live, "nowhere"), retired);   // -e misses it; -L catches it
  refuses("rename target is a dangling symlink");
  rmSync(retired);

  git(repo, "worktree", "unlock", live);
  refuses("unlocked worktree: rollback would expire with the next prune");
  git(repo, "worktree", "lock", "--reason", "live pi config", live);

  refuses("a worktree of a different repo", smallRepo());

  // every fault removed: the same tree migrates, so each refusal above came from its fault
  const r = runBlock(MIGRATE, live, repo);
  assert.equal(r.status, 0, r.stderr);
});

test("rollback preconditions stop before the rename", () => {
  const { repo, live } = linkedLive();
  const active = join(live, ".git");
  const retired = join(live, ".git-pawprint-retired");
  const pointer = readFileSync(active, "utf8");
  assert.equal(runBlock(MIGRATE, live, repo).status, 0);

  writeFileSync(active, "gitdir: /elsewhere\n");
  assert.notEqual(runBlock(ROLLBACK, live, repo).status, 0, "existing active pointer must stop rollback");
  assert.equal(readFileSync(active, "utf8"), "gitdir: /elsewhere\n", "active pointer untouched");
  assert.equal(readFileSync(retired, "utf8"), pointer, "retired pointer untouched");
  rmSync(active);

  rmSync(retired);
  mkdirSync(retired);
  assert.notEqual(runBlock(ROLLBACK, live, repo).status, 0, "retired-as-directory must stop rollback");
  assert.ok(!existsSync(active), "the directory never became .git");
  rmdirSync(retired);

  // both faults removed: the same tree rolls back
  writeFileSync(retired, pointer);
  const r = runBlock(ROLLBACK, live, repo);
  assert.equal(r.status, 0, r.stderr);
});

/** A clone on main whose origin has since gained the commit "v2". */
function behindOrigin() {
  const origin = smallRepo();
  const repo = join(dirname(origin), "clone");
  git(origin, "clone", "-q", origin, repo);
  writeFileSync(join(origin, "agent", "AGENTS.md"), "v2\n");
  commit(origin, "v2");
  return { repo, originHead: git(origin, "rev-parse", "HEAD") };
}

test("source refresh fast-forwards main and remains attached", () => {
  const { repo, originHead } = behindOrigin();
  const r = runBlock(REFRESH, repo, repo);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(git(repo, "rev-parse", "main"), originHead, "main fast-forwarded");
  assert.equal(git(repo, "branch", "--show-current"), "main", "still attached to main");
  assert.equal(readFileSync(join(repo, "agent", "AGENTS.md"), "utf8"), "v2\n");
});

test("source refresh refuses a detached or task checkout before fetch, merge or apply", () => {
  const { repo } = behindOrigin();
  const state = () => [git(repo, "rev-parse", "HEAD"), git(repo, "branch", "--show-current"), git(repo, "for-each-ref"), git(repo, "status", "--porcelain")];
  for (const checkout of [["--detach"], ["-c", "task"]]) {
    git(repo, "switch", "-q", ...checkout);
    const before = state();
    const r = runBlock(`${REFRESH}touch "$CLONE/applied"\n`, repo, repo);
    assert.notEqual(r.status, 0, "non-main checkout must stop the deploy sequence");
    assert.deepEqual(state(), before, `${checkout.join(" ")}: no fetch, merge, branch switch or apply`);
    assert.ok(!existsSync(join(repo, ".git", "FETCH_HEAD")), "fetch step not reached");
  }
});

test("source refresh refuses a non-fast-forward without merging or applying", () => {
  const { repo } = behindOrigin();
  writeFileSync(join(repo, "README.md"), "local\n");
  commit(repo, "local");
  const head = git(repo, "rev-parse", "HEAD");
  const r = runBlock(`${REFRESH}touch "$CLONE/applied"\n`, repo, repo);
  assert.notEqual(r.status, 0);
  assert.equal(git(repo, "branch", "--show-current"), "main");
  assert.equal(git(repo, "rev-parse", "HEAD"), head, "no merge commit or reset");
  assert.equal(git(repo, "status", "--porcelain"), "", "tree untouched, apply step not reached");
});

test("migration completion frees main without touching live files or unrelated worktrees; rollback then cannot relink", () => {
  const { repo, live } = linkedLive();
  const unrelated = join(mktmp("mig"), "task");
  git(repo, "worktree", "add", "-qb", "task", unrelated);
  const files = manifest(join(live, "agent"));
  const pointer = readFileSync(join(live, ".git"), "utf8");
  const admin = pointer.trim().replace(/^gitdir: /, "");
  const mig = runBlock(MIGRATE, live, repo);
  assert.equal(mig.status, 0, mig.stderr);
  const dryRun = runBlock(UNLOCK, live, repo);
  assert.equal(dryRun.status, 0, dryRun.stderr);
  const candidates = `${dryRun.stdout}${dryRun.stderr}`.trim();
  assert.equal(candidates.split("\n").length, 1, "only the retired entry may be pruned");
  assert.ok(candidates.startsWith(`Removing worktrees/${admin.split("/").at(-1)}:`), candidates);
  const prune = runBlock(PRUNE, live, repo);
  assert.equal(prune.status, 0, prune.stderr);
  assert.equal(git(repo, "branch", "--show-current"), "main", "base returned to main");
  assert.ok(!git(repo, "worktree", "list").includes(live), "admin entry gone");
  assert.equal(git(unrelated, "branch", "--show-current"), "task", "unrelated worktree kept");
  assert.deepEqual(manifest(join(live, "agent")), files);
  assert.ok(!existsSync(join(live, ".git")), "live remains plain");

  assert.notEqual(runBlock(ROLLBACK, live, repo).status, 0, "rollback reports failure once the entry is pruned");
  assert.equal(readFileSync(join(live, ".git"), "utf8"), pointer, "the gitfile was renamed back: only the pruned entry is missing");
  assert.notEqual(runBlock('git -C "$CLONE" worktree repair "$LIVE"', live, repo).status, 0, "repair cannot recreate the pruned entry");
  assert.notEqual(runBlock('git -C "$LIVE" status', live, repo).status, 0, "still not a worktree");
  assert.ok(!git(repo, "worktree", "list").includes(live), "no admin entry came back");
});
