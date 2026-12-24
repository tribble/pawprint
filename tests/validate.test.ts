// validate.sh: the read-only audit of a plain live dir. One real deploy covers the
// whole print: green → drift named → re-apply → green, with runtime-owned and
// unmanaged live additions never drift. Every other refusal starts from a small
// tracked print that audits green and changes one thing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, linkSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { REPO, fixtureFiles, git, mktmp, piPackageDir, setupAll } from "./fixture.ts";

// Every child env below spreads process.env: an inherited GIT_DIR or GIT_WORK_TREE outranks `git -C`.
for (const name of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).trim().split("\n")) delete process.env[name];

const ENV_OK = {
  ...process.env,
  PAWPRINT_PI_PKG: piPackageDir(),
  CLOUDFLARE_ACCOUNT_ID: "SENTINEL-ACCOUNT-9f8",
  CLOUDFLARE_GATEWAY_ID: "SENTINEL-GATEWAY-2b7",
};

function commitAll(repo: string) {
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--no-verify", "-m", "fixture");
}
function validate(repo: string, target: string, env: NodeJS.ProcessEnv = ENV_OK) {
  return spawnSync("bash", [join(repo, "scripts", "validate.sh"), "--target", target], { encoding: "utf8", env });
}
/** Every line validate.sh prints for a failed check. */
const problems = (out: string) => out.split("\n").filter((l) => /^(DRIFT|[a-z]* ?(MISSING|GIT-LINKED|DIFF|LONG|ORPHAN|FAIL)|secrets: )/.test(l));

const FILES = ["AGENTS.md", "cloak.json", "presets.json", "settings.json", "mcp.json"];
/** A tracked print of a few files plus a live dir matching it, in the formats apply writes. */
function smallPrint(overrides: object = {}) {
  const repo = join(mktmp("v"), "repo");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, "agent"));
  for (const f of ["validate.sh", "apply-config.ts"]) copyFileSync(join(REPO, "scripts", f), join(repo, "scripts", f));
  for (const f of FILES) writeFileSync(join(repo, "agent", f), f === "mcp.json" ? "{}\n" : "{}");
  writeFileSync(join(repo, "manifest.json"), JSON.stringify({
    files: FILES, about: Object.fromEntries(FILES.map((f) => [f, { does: "x" }])),
    tools: ["node"], env: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_GATEWAY_ID"], ...overrides,
  }));
  commitAll(repo);
  const root = join(dirname(repo), "pi");
  cpSync(join(repo, "agent"), join(root, "agent"), { recursive: true });
  return { repo, root, agent: join(root, "agent") };
}

test("real deploy → green; changed managed values and missing/differing files are named, runtime and unmanaged additions are not; re-apply → green", () => {
  const repo = fixtureFiles();
  commitAll(repo);
  const live = join(mktmp("v"), "pi");
  const agent = join(live, "agent");
  const deployed = setupAll(repo, live);
  assert.equal(deployed.status, 0, deployed.stderr + deployed.stdout);
  const fresh = validate(repo, agent);
  assert.equal(fresh.status, 0, fresh.stderr + fresh.stdout);
  for (const line of ["VALID: live config matches the print", `live:          applied (${agent} matches the print)`, "manifest ok:", "about ok:", "tool ok:", "env ok:", "secrets ok:"])
    assert.ok(fresh.stdout.includes(line), line);
  // managed drift: a managed value changed, a managed MCP url changed, a
  // source-only file differs, one is missing
  const settingsPath = join(agent, "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  settings.quietStartup = false;
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  const mcpPath = join(agent, "mcp.json");
  const mcp = JSON.parse(readFileSync(mcpPath, "utf8"));
  mcp.mcpServers["slack-workos"].url = "https://wrong.example/mcp";
  writeFileSync(mcpPath, JSON.stringify(mcp, null, 2));
  writeFileSync(join(agent, "AGENTS.md"), readFileSync(join(agent, "AGENTS.md"), "utf8") + "\nlive edit\n");
  rmSync(join(agent, "cloak.json"));
  // runtime and unmanaged additions: none of this is drift
  writeFileSync(join(agent, "auth.json"), "SENTINEL");
  mkdirSync(join(agent, "sessions"));
  writeFileSync(join(agent, "sessions", "s.jsonl"), "{}");
  writeFileSync(join(agent, "configs", "new.md"), "new\n");
  const stamped = { ...JSON.parse(readFileSync(settingsPath, "utf8")), lastChangelogVersion: "999.0.0", deviceId: "synthetic", editorPaddingX: 9 };
  writeFileSync(settingsPath, JSON.stringify(stamped, null, 2));
  const mcpPlus = JSON.parse(readFileSync(mcpPath, "utf8"));
  mcpPlus.mcpServers["local-only"] = { command: "fake" };
  mcpPlus.mcpServers["slack-workos"].enabled = false;
  mcpPlus.autoEnableCodemode = false;
  writeFileSync(mcpPath, JSON.stringify(mcpPlus, null, 2));

  const r = validate(repo, agent);
  assert.equal(r.status, 1);
  assert.deepEqual(problems(r.stdout).sort(), [
    "DRIFT:         AGENTS.md (differs from source — setup.sh --apply)",
    "DRIFT:         mcp.json (managed values differ — setup.sh --apply)",
    "DRIFT:         settings.json (managed values differ — setup.sh --apply)",
    "MISSING:       cloak.json (setup.sh --apply)",
  ]);

  // re-apply repairs the drift; every runtime/unmanaged addition stays and is green
  const again = setupAll(repo, live);
  assert.equal(again.status, 0, again.stderr + again.stdout);
  const ok = validate(repo, agent);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.ok(readFileSync(settingsPath, "utf8").includes("999.0.0"), "runtime stamp kept through re-apply");
  assert.ok(JSON.parse(readFileSync(mcpPath, "utf8")).mcpServers["local-only"], "live-only server kept");
});

test("a git-linked target (gitfile or .git directory) fails naming the migration, however the target is spelled", () => {
  const { repo, root, agent } = smallPrint();
  const clean = validate(repo, agent);
  assert.equal(clean.status, 0, `the small print audits green: ${clean.stderr}${clean.stdout}`);
  const refused = (spelling: string) => {
    const r = validate(repo, spelling);
    assert.equal(r.status, 1, spelling);
    assert.deepEqual(problems(r.stdout).map((l) => l.replace(/^(live GIT-LINKED: ).*(retire the worktree metadata).*/, "$1$2")), ["live GIT-LINKED: retire the worktree metadata"], spelling);
  };
  writeFileSync(join(root, ".git"), "gitdir: /elsewhere\n");
  // string concatenation, not path.join: join() would normalize the aliases away
  for (const spelling of [agent, `${agent}/.`, `${agent}/`]) refused(spelling);
  rmSync(join(root, ".git"));
  mkdirSync(join(root, ".git"));   // a full repo, not a linked worktree
  refused(agent);
});

test("an empty or '..' --target is refused before any audit runs", () => {
  for (const [t, pattern] of [["", /empty --target/], ["/nonexistent/x/../agent", /'\.\.'.*without \.\./]] as const) {
    const r = spawnSync("bash", [join(REPO, "scripts", "validate.sh"), "--target", t], { encoding: "utf8", env: ENV_OK });
    assert.equal(r.status, 2, t || "(empty)");
    assert.match(r.stderr, pattern);
    assert.equal(r.stdout, "", "no audit output from a refused run");
  }
});

test("a symlinked config root is not silently followed (validate names it unsafe)", () => {
  const { repo, root, agent } = smallPrint();
  renameSync(root, `${root}-real`);   // every file still matches, reached through a symlinked .pi
  symlinkSync(`${root}-real`, root);
  const r = validate(repo, agent);
  assert.equal(r.status, 1, "symlinked root must not validate clean");
  const lines = problems(r.stdout);
  assert.equal(lines.length, FILES.length, r.stdout);
  for (const l of lines) assert.match(l, /unsafe live shape|refusing symlinked path component/, "the guard's reason is named, not a diff");
});

test("catalog: files[] out of step with tracked agent/ files, a missing/empty/overlong `does` and an orphan `about` are each named", () => {
  const { repo, agent } = smallPrint({
    files: ["AGENTS.md", "presets.json", "settings.json", "mcp.json", "ghost.md"],   // ships cloak.json, has no ghost.md
    about: { "AGENTS.md": { does: "x".repeat(80) }, "presets.json": { does: "x".repeat(81) }, "settings.json": { does: "" }, "ghost.md": { does: "x" }, "z.md": { does: "orphan" } },
  });
  const r = validate(repo, agent);
  assert.equal(r.status, 1);
  assert.deepEqual(r.stdout.split("\n").filter((l) => /^[<>] /.test(l)), ["< ghost.md", "> cloak.json"]);
  assert.deepEqual(problems(r.stdout), [
    "MISSING:       ghost.md (setup.sh --apply)",
    "manifest DIFF: files[] vs git ls-files agent/ (< manifest, > tracked)",
    "about MISSING: settings.json",
    "about MISSING: mcp.json",
    "about LONG:    presets.json (81 chars)",
    "about ORPHAN:  z.md (not in files[])",
  ]);
});

test("missing env var → validate fails naming it (presence, never values)", () => {
  const { repo, agent } = smallPrint();
  const env: NodeJS.ProcessEnv = { ...ENV_OK };
  delete env.CLOUDFLARE_ACCOUNT_ID;
  const r = validate(repo, agent, env);
  assert.equal(r.status, 1);
  assert.deepEqual(problems(r.stdout), ["env MISSING:   CLOUDFLARE_ACCOUNT_ID"]);
  assert.ok(!r.stdout.includes("SENTINEL-GATEWAY-2b7"), "values never printed");
});

test("unsafe live file shapes are rejected even with matching content: symlinked, hardlinked, or non-regular", () => {
  const { repo, root, agent } = smallPrint();
  const aside = (f: string) => { renameSync(join(agent, f), join(root, f)); return join(root, f); };
  symlinkSync(aside("AGENTS.md"), join(agent, "AGENTS.md"));
  linkSync(aside("cloak.json"), join(agent, "cloak.json"));
  rmSync(join(agent, "presets.json"));
  mkdirSync(join(agent, "presets.json"));
  symlinkSync(aside("settings.json"), join(agent, "settings.json"));   // the merge alone would pass it
  const r = validate(repo, agent);
  assert.equal(r.status, 1, r.stdout);
  const lines = problems(r.stdout);
  assert.deepEqual(lines.slice(0, 3), ["AGENTS.md", "cloak.json", "presets.json"].map((f) => `DRIFT:         ${f} (unsafe live shape — symlinked path, hardlink, or not a regular file; fix by hand)`));
  assert.match(lines[3]!, /^DRIFT: +settings\.json — apply-config: refusing symlinked path component/);
  assert.equal(lines.length, 4, r.stdout);
});

test("fake ghp_ token committed in a clone, then deleted → validate still fails on the secrets line", () => {
  const t = mktmp("v5");
  const clone = join(mktmp("v5repo"), "repo");
  execFileSync("git", ["clone", "-q", REPO, clone]);
  copyFileSync(join(REPO, "scripts", "validate.sh"), join(clone, "scripts", "validate.sh"));
  assert.ok(validate(clone, t).stdout.includes("secrets ok:"), "clean history passes the scan");
  // split so this source file never contains a token-shaped literal itself
  const fake = "ghp_" + "Qm7xT2vLp9RkZs4WnJ3hYb8CdF6gAe1UiO5tX0".slice(0, 36);
  writeFileSync(join(clone, "agent", "leak.txt"), `token = "${fake}"\n`);
  git(clone, "add", "-f", "agent/leak.txt");
  git(clone, "commit", "-q", "--no-verify", "-m", "leak");
  git(clone, "rm", "-q", "agent/leak.txt");
  git(clone, "commit", "-q", "--no-verify", "-m", "delete the leak");
  const r = validate(clone, t);
  assert.equal(r.status, 1);
  assert.ok(r.stdout.includes("secrets FAIL:"), r.stdout);
  assert.ok(!r.stdout.includes(fake), "secret never printed");
  // gitleaks parses git's patch output: a colored patch silently scans as clean,
  // and a git failure leaves gitleaks exiting 0 with "0 commits scanned"
  const gitEnv = (key: string, value: string) =>
    ({ ...ENV_OK, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: value });
  assert.ok(validate(clone, t, gitEnv("color.ui", "always")).stdout.includes("secrets FAIL:"), "colored patch still fails");
  const broken = validate(clone, t, gitEnv("diff.algorithm", "nope"));
  assert.equal(broken.status, 1);
  assert.match(broken.stdout, /secrets FAIL:.*diff\.algorithm/, "git error is reported, not passed as clean");
});
