// Throwaway source copies; Git-dependent tests also get main and a bare origin.
// The live dir setup creates is plain — never a worktree, never ~/.pi. Scratch lives in
// git-ignored `.setup-scratch-*` dirs under this checkout (never /tmp, so test
// fixtures never leave the task worktree) and is removed at process exit.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";

export const REPO = join(import.meta.dirname, "..");

const made: string[] = [];
process.on("exit", () => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

/** mkdtemp under the checkout (git-ignored by the default-deny policy). */
export function mktmp(prefix: string): string {
  const dir = mkdtempSync(join(REPO, `.setup-scratch-${prefix}-`));
  made.push(dir);
  return dir;
}

// maintenance.auto=false: git ≥ 2.54 detaches `maintenance run --auto` after a
// commit, which packs the loose objects while `clone --bare` is still copying them.
export function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "maintenance.auto=false", ...args], { encoding: "utf8" }).trim();
}

export function fixtureFiles(source = REPO): string {
  const dir = mktmp("fx");
  const repo = join(dir, "repo");
  // Include legitimate uncommitted source, but never ignored scratch or .git.
  mkdirSync(repo, { recursive: true });
  const files = git(source, "ls-files", "-c", "-o", "--exclude-standard", "-z").split("\0").filter(Boolean);
  const deleted = new Set(git(source, "ls-files", "-d", "-z").split("\0"));
  for (const file of new Set(files)) {
    if (deleted.has(file)) continue;
    const destination = join(repo, file);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(source, file), destination);
  }
  return repo;
}

export function fixtureRepo(source = REPO): string {
  const repo = fixtureFiles(source);
  const dir = dirname(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");   // the copied default-deny .gitignore decides what is tracked
  git(repo, "commit", "-q", "--no-verify", "-m", "fixture");
  execFileSync("git", ["clone", "-q", "--bare", repo, join(dir, "origin.git")]);
  git(repo, "remote", "add", "origin", join(dir, "origin.git"));
  git(repo, "fetch", "-q");
  git(repo, "branch", "-q", "-u", "origin/main", "main");
  return repo;
}

/** The worktree's development SDK; runtime deployment still resolves the installed Pi. */
export function piPackageDir(): string {
  return join(REPO, "node_modules", "@earendil-works", "pi-coding-agent");
}

/** setup.sh --all --config-only from `repo` onto `<live>/agent`; returns the spawn result. */
export function setupAll(repo: string, live: string, extra: string[] = [], env = process.env) {
  // PAWPRINT_PI_PKG: a PATH-stubbed `mise` (machinery tests) must not break the
  // settings writer's pi-package resolution.
  return spawnSync("bash", [join(repo, "setup.sh"), "--all", "--config-only", "--target", join(live, "agent"), ...extra], {
    encoding: "utf8",
    env: { ...env, HOME: env.HOME === process.env.HOME ? mktmp("setup-home") : env.HOME, PATH: env.PATH === process.env.PATH ? `${dirname(process.execPath)}:${env.PATH}` : env.PATH, PAWPRINT_PI_PKG: piPackageDir() },
  });
}

/** Every entry under `dir` without following links: file hash, or a symlink's target. */
export function manifest(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isSymbolicLink()) out.set(relative(dir, p), "link:" + readlinkSync(p));
      else out.set(relative(dir, p), createHash("sha256").update(readFileSync(p)).digest("hex"));
    }
  };
  walk(dir);
  return out;
}
export function manifestDiff(a: Map<string, string>, b: Map<string, string>): string[] {
  const keys = new Set([...a.keys(), ...b.keys()]);
  return [...keys].filter((k) => a.get(k) !== b.get(k)).sort();
}
