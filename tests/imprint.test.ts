// imprint.test.ts — setup.sh, encoded. `--all` APPLIES the print onto a plain
// live dir (never a git worktree): source-only files copy, settings.json and
// mcp.json merge field-aware so runtime-owned and unmanaged live values
// survive. `--only` copies manifest paths for adopters (with backups); its
// settings.json/mcp.json get the same field-aware merge. Path entrypoints
// refuse any '..' component, a newline, or an empty target outright, never
// glob wildcard characters, and never resolve a symlinked path for the
// caller. Writable sources are fresh file copies; only Git contracts get repositories.
// Nothing here touches this checkout's git or ~/.pi.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync, writeFileSync, readFileSync, existsSync, linkSync,
  rmSync, chmodSync, readdirSync, lstatSync, realpathSync, symlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fixtureFiles, git, manifest, manifestDiff, mktmp, piPackageDir, setupAll } from "./fixture.ts";
import { agentBrowserBin, reinstallCommand } from "../agent/extensions/agent-browser-cli.ts";

const REPO = join(import.meta.dirname, "..");
const PRINT = join(REPO, "agent");

const printFiles: string[] = JSON.parse(readFileSync(join(REPO, "manifest.json"), "utf8")).files;

// Every child env below spreads process.env: an ambient target would send default-target runs to a real dir.
delete process.env.PAWPRINT_TARGET;
// Same for repository-local Git variables: an inherited GIT_CONFIG outranks the scratch GIT_DIR below.
for (const name of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).trim().split("\n")) delete process.env[name];

// setup.sh wires core.hooksPath into the checkout it runs from; GIT_DIR sends
// that write to a scratch repo so tests never touch this checkout's .git/config.
const GIT_DIR = mktmp("gitdir");
execFileSync("git", ["init", "-q", "--bare", GIT_DIR]);
const SETUP_ENV = { ...process.env, HOME: mktmp("setup-home"), PATH: `${join(process.execPath, "..")}:${process.env.PATH}`, GIT_DIR, PAWPRINT_PI_PKG: piPackageDir() };
function runSetup(args: string[]) {
  return execFileSync("bash", [join(REPO, "setup.sh"), ...args], { encoding: "utf8", env: SETUP_ENV });
}
function spawnSetup(args: string[]) {  // for asserting on exit status + stderr
  return spawnSync("bash", [join(REPO, "setup.sh"), ...args], { encoding: "utf8", env: SETUP_ENV });
}
// Flow and guard cases need a few manifest files, not the inventory (test 1 applies every
// file): the source copy keeps manifest order, so the browser binding still precedes settings.json.
const FLOW_FILES = new Set(["AGENTS.md", "mcp.json", "extensions/agent-browser-cli.ts", "settings.json", "cloak.json"]);
function flowFixture(files = FLOW_FILES): string {
  const repo = fixtureFiles();
  const m = JSON.parse(readFileSync(join(repo, "manifest.json"), "utf8"));
  m.files = m.files.filter((f: string) => files.has(f));
  writeFileSync(join(repo, "manifest.json"), JSON.stringify(m));
  return repo;
}
// Setup never writes its source, so cases that leave the source alone share one copy. It is a
// copy, not this checkout: a guard that fails must not reach real files.
const FLOW = flowFixture();
function flowSetup(args: string[], { repo = FLOW, cwd, env }: { repo?: string; cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  return spawnSync("bash", [join(repo, "setup.sh"), ...args], { encoding: "utf8", cwd, env: { ...SETUP_ENV, ...env } });
}

test("1. fresh target: plain live dir with every manifest file applied, no git anywhere, machinery never invoked", () => {
  const repo = fixtureFiles();
  const source = manifest(repo);
  const live = join(mktmp("w1"), "pi");
  // PATH shim: any machinery invocation of these tools leaves a trace file
  const bin = mktmp("w1bin");
  const trace = join(bin, "TRACE");
  for (const tool of ["pi", "npm", "mise", "gh", "agent-browser"]) {
    writeFileSync(join(bin, tool), `#!/bin/sh\necho ${tool} >> "${trace}"\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  const r = setupAll(repo, live, [], { ...process.env, PATH: `${bin}:${process.env.PATH}`, GIT_DIR });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  for (const f of printFiles) assert.ok(existsSync(join(live, "agent", f)), `applied: ${f}`);
  // the merged files carry the source's managed values
  assert.deepEqual(JSON.parse(readFileSync(join(live, "agent", "settings.json"), "utf8")), JSON.parse(readFileSync(join(PRINT, "settings.json"), "utf8")));
  assert.deepEqual(JSON.parse(readFileSync(join(live, "agent", "mcp.json"), "utf8")), JSON.parse(readFileSync(join(PRINT, "mcp.json"), "utf8")));
  assert.ok(!existsSync(join(live, ".git")), "plain dir: no git linkage");
  assert.ok(!existsSync(join(live, "agent", "auth.json")), "no runtime files are created");
  assert.match(r.stdout, /^applied: .*settings\.json$/m);
  assert.match(r.stdout, /Manual steps remain: \/login/);
  assert.ok(r.stdout.includes("machine machinery: SKIPPED"));
  assert.ok(!existsSync(trace), "no machinery tool was invoked");
  assert.deepEqual(manifestDiff(source, manifest(repo)), [], "the source checkout is never touched");
});

test("3. a git-linked live dir is refused (migrate metadata first), nothing written", () => {
  const live = join(mktmp("w3"), "pi");
  mkdirSync(join(live, "agent"), { recursive: true });
  writeFileSync(join(live, "agent", "auth.json"), "SENTINEL");
  execFileSync("git", ["init", "-q", live]);
  const before = manifest(live);
  for (const args of [["--all", "--config-only"], ["--apply"]]) {
    const r = flowSetup([...args, "--target", join(live, "agent")]);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, /still git-linked — retire the worktree metadata first/);
  }
  assert.deepEqual(manifestDiff(before, manifest(live)), [], "nothing written by a refused run");
});

test("3b. copy side: a symlinked destination or source, or a hardlinked destination, is refused, never written through", () => {
  // apply.test.ts holds settings.json/mcp.json to the same refusals in apply-config.ts
  for (const kind of ["symlink", "hardlink"]) {
    const live = join(mktmp("w3b"), "agent");
    mkdirSync(live);
    const sentinel = join(mktmp("w3b-sentinel"), "sentinel");
    writeFileSync(sentinel, "SENTINEL");
    if (kind === "symlink") symlinkSync(sentinel, join(live, "cloak.json"));
    else linkSync(sentinel, join(live, "cloak.json"));
    const r = flowSetup(["--only", "cloak.json", "--target", live]);
    assert.equal(r.status, 1, kind);
    assert.match(r.stderr, kind === "symlink" ? /REFUSED: +cloak\.json — symlinked path component/ : /REFUSED: +cloak\.json — hardlinked elsewhere/);
    assert.equal(readFileSync(sentinel, "utf8"), "SENTINEL", `nothing written through the ${kind}`);
    assert.deepEqual(readdirSync(live), ["cloak.json"], `${kind}: no backup either`);
    assert.equal(lstatSync(join(live, "cloak.json")).isSymbolicLink(), kind === "symlink", "the link itself is untouched");
  }
  const repo = flowFixture();
  const live = join(mktmp("w3b"), "agent");
  rmSync(join(repo, "agent", "cloak.json"));
  symlinkSync(join(repo, "agent", "AGENTS.md"), join(repo, "agent", "cloak.json"));
  const r = flowSetup(["--only", "cloak.json", "--target", live], { repo });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /REFUSED: +cloak\.json — symlinked path component/);
  assert.ok(!existsSync(live), "nothing written from a symlinked source");
});

test("4. a refused live settings.json stops the apply: the file is never overwritten, later files never written", () => {
  const live = join(mktmp("w4"), "agent");
  mkdirSync(live);
  writeFileSync(join(live, "settings.json"), "{ not json");
  const r = flowSetup(["--apply", "--target", live]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not valid JSON — not touching it/);
  assert.equal(readFileSync(join(live, "settings.json"), "utf8"), "{ not json", "malformed file untouched");
  assert.ok(existsSync(join(live, "mcp.json")), "earlier files are applied");
  assert.ok(!existsSync(join(live, "cloak.json")), "the refusal stops the apply before cloak.json");
});

test("5. --all needs an agent/ target", () => {
  const live = join(mktmp("w5"), "config");
  const r = flowSetup(["--all", "--config-only", "--target", live]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /must be an agent\/ dir/);
  assert.ok(!existsSync(live), "nothing created");
});

test("11. --list: JSON catalog on stdout only, one entry per manifest file, every `does` filled", () => {
  const files: string[] = JSON.parse(readFileSync(join(REPO, "manifest.json"), "utf8")).files;
  const r = spawnSetup(["--list"]);
  assert.equal(r.status, 0);
  assert.equal(r.stderr, "");
  const list: { path: string; does: string; needs: string[]; personal: boolean }[] = JSON.parse(r.stdout);
  assert.deepEqual(list.map((e) => e.path), files);
  for (const e of list) {
    assert.ok(e.does.trim(), `does: ${e.path}`);
    assert.ok(Array.isArray(e.needs) && typeof e.personal === "boolean", e.path);
  }
});

test("11b. --list on a TTY: prints a table (path, P, does), not JSON", () => {
  // BSD `script` gives setup.sh a pseudo-TTY so [ -t 1 ] is true and exits with its child's
  // status; pipefail keeps that status past col -b, which strips script's ^D/backspace/CR
  // artifacts. With a piped stdin `script` prints nothing, hence </dev/null.
  const tools = spawnSync("sh", ["-c", "command -v script && command -v col"], { encoding: "utf8" });
  if (process.platform !== "darwin" || tools.status !== 0) return;   // the BSD script/col syntax is macOS-only
  const r = spawnSync("bash", ["-c", `set -o pipefail; script -q /dev/null bash "${join(REPO, "setup.sh")}" --list </dev/null | col -b`], { encoding: "utf8", env: SETUP_ENV });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const lines = r.stdout.split("\n").filter((l) => l.trim());
  assert.ok(lines.length > 1, `a header and rows, got: ${JSON.stringify(r.stdout)}`);
  assert.ok(lines[0]!.startsWith("path"), `table header, got: ${lines[0]?.trim()}`);
  assert.ok(r.stdout.includes("does"), "has the does column");
  assert.ok(r.stdout.includes("AGENTS.md"), "has a data row");
  assert.throws(() => JSON.parse(r.stdout), "TTY output is a table, not JSON");
});

test("12. --only: exactly the named files (+ backup of a differing one); unknown path exits 2 untouched; personal warns", () => {
  const t = mktmp("t12");
  const bad = spawnSetup(["--target", t, "--only", "cloak.json", "nope/x.ts"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /nope\/x\.ts/);
  assert.deepEqual([...manifest(t).keys()], [], "unknown path: nothing copied");
  // an empty arg is not a path: raw, it once selected the target dir itself and cp -a'd it into its own backup
  writeFileSync(join(t, "auth.json"), "SENTINEL");
  const empty = spawnSetup(["--target", t, "--only", "cloak.json", ""]);
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /not in manifest\.json files\[\]: ""/);
  assert.deepEqual([...manifest(t).keys()], ["auth.json"], "empty path: nothing copied, nothing backed up");
  rmSync(join(t, "auth.json"));

  mkdirSync(join(t, "configs"), { recursive: true });
  writeFileSync(join(t, "configs", "ws.json"), "// mine\n");
  const dry = runSetup(["--dry-run", "--target", t, "--only", "configs/ws.json", "cloak.json"]);
  assert.equal((dry.match(/^DRY: cp -a /gm) ?? []).length, 3, "plan: one backup + two copies");
  assert.deepEqual([...manifest(t).keys()], ["configs/ws.json"], "dry-run wrote nothing");

  const r = spawnSetup(["--target", t, "--only", "configs/ws.json", "cloak.json"]);
  assert.equal(r.status, 0, r.stderr);
  const got = [...manifest(t).keys()].sort();
  const bak = got.find((f) => f.startsWith("configs/ws.json.bak-pawprint-"));
  assert.ok(bak, "differing file was backed up");
  assert.deepEqual(got, ["configs/ws.json", bak!, "cloak.json"].sort(), "exactly the two files + the backup");
  assert.equal(readFileSync(join(t, bak!), "utf8"), "// mine\n");
  assert.equal(readFileSync(join(t, "configs", "ws.json"), "utf8"), readFileSync(join(PRINT, "configs", "ws.json"), "utf8"));
  assert.equal(r.stderr.trim(), "configs/ws.json encodes tribble's own choices — read it before you keep it", "personal file warns, non-personal is silent");
  assert.ok(!r.stdout.includes("Manual steps remain") && r.stdout.includes("machine machinery: SKIPPED"));
});

test("12b. --only of settings.json/mcp.json shares the field-aware merge: managed win, unmanaged live values survive", () => {
  const t = mktmp("t12b");
  const srcSettings = JSON.parse(readFileSync(join(PRINT, "settings.json"), "utf8"));
  const srcMcp = JSON.parse(readFileSync(join(PRINT, "mcp.json"), "utf8"));
  writeFileSync(join(t, "settings.json"), JSON.stringify({
    defaultModel: "live/other-model",
    lastChangelogVersion: "999.0.0",
    editorPaddingX: 9,
  }));
  writeFileSync(join(t, "mcp.json"), JSON.stringify({
    mcpServers: {
      "slack-workos": { url: "https://wrong.example/mcp", enabled: false },
      "local-only": { command: "fake-server" },
    },
  }));
  const r = spawnSetup(["--target", t, "--only", "settings.json", "mcp.json", "extensions/agent-browser-cli.ts"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^settings\.json encodes tribble's own choices — read it before you keep it$/m);
  const settings = JSON.parse(readFileSync(join(t, "settings.json"), "utf8"));
  assert.equal(settings.defaultModel, srcSettings.defaultModel, "managed value wins");
  assert.equal(settings.lastChangelogVersion, "999.0.0", "runtime stamp survives");
  assert.equal(settings.editorPaddingX, 9, "live-only preference survives");
  const mcp = JSON.parse(readFileSync(join(t, "mcp.json"), "utf8"));
  assert.deepEqual(mcp.mcpServers["slack-workos"], { ...srcMcp.mcpServers["slack-workos"], enabled: false });
  assert.deepEqual(mcp.mcpServers["local-only"], { command: "fake-server" }, "live-only server survives");
});

test("12i. the browser binding lands before settings.json selects its wrapper: a refused binding keeps the old settings; --only enforces it in any order", () => {
  const ext = "extensions/agent-browser-cli.ts";
  const oldSettings = JSON.stringify({ packages: ["git:github.com/fitchmultz/pi-agent-browser-native@old-pin"] });
  const blocked = () => {   // a directory where the binding goes: imprint_copy refuses it
    const t = join(mktmp("t12i"), "agent");
    mkdirSync(join(t, ext), { recursive: true });
    writeFileSync(join(t, "settings.json"), oldSettings);
    return t;
  };
  for (const args of [["--apply", "--config-only"], ["--only", "settings.json", ext]]) {
    const t = blocked();
    const r = flowSetup([...args, "--target", t]);
    assert.notEqual(r.status, 0, args.join(" "));
    assert.match(r.stderr, /REFUSED: +extensions\/agent-browser-cli\.ts — not a regular file/, args.join(" "));
    assert.equal(readFileSync(join(t, "settings.json"), "utf8"), oldSettings, `${args.join(" ")}: the old wrapper pin stays`);
    assert.deepEqual(readdirSync(join(t, ext)), [], `${args.join(" ")}: never copied INTO the directory`);
  }

  // settings.json alone: refused (also under --dry-run) unless this exact binding is already there
  const t = join(mktmp("t12i-only"), "agent");
  mkdirSync(t);
  writeFileSync(join(t, "settings.json"), oldSettings);
  for (const extra of [[], ["--dry-run"]]) {
    const r = spawnSetup([...extra, "--target", t, "--only", "settings.json"]);
    assert.equal(r.status, 2, extra.join(" "));
    assert.match(r.stderr, /REFUSED: +settings\.json — its browser wrapper needs this checkout's extensions\/agent-browser-cli\.ts in .* first; add extensions\/agent-browser-cli\.ts to --only/);
    assert.equal(readFileSync(join(t, "settings.json"), "utf8"), oldSettings);
    assert.ok(!existsSync(join(t, ext)), "an unselected file is never copied");
  }
  mkdirSync(join(t, "extensions"));
  writeFileSync(join(t, ext), "// another binding\n");
  assert.equal(spawnSetup(["--target", t, "--only", "settings.json"]).status, 2, "a different binding does not count");
  writeFileSync(join(t, ext), readFileSync(join(PRINT, ext)));
  const r = spawnSetup(["--target", t, "--only", "settings.json"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    JSON.parse(readFileSync(join(t, "settings.json"), "utf8")).packages,
    JSON.parse(readFileSync(join(PRINT, "settings.json"), "utf8")).packages,
    "applied once the exact binding is present",
  );
});

test("13. no selector: bare setup.sh refuses (exit 2, pointer on stderr, target untouched); selector combos are refused too", () => {
  const t = mktmp("t13");
  writeFileSync(join(t, "auth.json"), "SENTINEL");
  const before = manifest(t);
  for (const args of [["--target", t], ["--dry-run", "--config-only", "--target", t]]) {
    const r = spawnSetup(args);
    assert.equal(r.status, 2, args.join(" "));
    assert.equal(r.stdout, "");
    for (const line of ["one person's pi config print", "--list", "--only <path>", "--all"])
      assert.ok(r.stderr.includes(line), `pointer mentions ${line}`);
  }
  for (const combo of [["--all", "--only", "cloak.json"], ["--all", "--apply"], ["--apply", "--only", "cloak.json"]]) {
    const r = spawnSetup(["--target", t, ...combo]);
    assert.equal(r.status, 2, combo.join(" "));
    assert.match(r.stderr, /exclusive/);
  }
  assert.deepEqual(manifestDiff(before, manifest(t)), [], "nothing written by any refused run");
});

test("3c. --apply refuses symlinked PARENT directories and writes nothing through them", () => {
  const live = join(mktmp("w3c"), "pi");
  mkdirSync(live, { recursive: true });
  const elsewhere = join(mktmp("w3c-out"), "elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  symlinkSync(elsewhere, join(live, "extensions"));
  const r = flowSetup(["--apply", "--target", live]);
  assert.notEqual(r.status, 0, "refused");
  assert.match(r.stderr, /REFUSED: +extensions\/agent-browser-cli\.ts — symlinked path component/);
  assert.deepEqual(readdirSync(elsewhere), [], "nothing written through the link");
  assert.equal(
    readFileSync(join(live, "AGENTS.md"), "utf8"),
    readFileSync(join(PRINT, "AGENTS.md"), "utf8"),
    "earlier files still applied (per-file fail-closed, non-transactional)",
  );
});

test("5b. --all --dry-run needs no pi/mise/npm installation and writes nothing", () => {
  const live = join(mktmp("w5b"), "pi");
  // a PATH with no mise/npm/pi: only node (symlinked real binary), jq and git
  const realbin = mktmp("w5b-realbin");
  symlinkSync(realpathSync(process.execPath), join(realbin, "node"));
  const env = {
    PATH: `${realbin}:/usr/bin:/bin`,
    HOME: mktmp("w5b-home"),
    GIT_DIR,
    CLOUDFLARE_ACCOUNT_ID: "x",
    CLOUDFLARE_GATEWAY_ID: "y",
  };
  const r = spawnSync("bash", [join(FLOW, "setup.sh"), "--all", "--dry-run", "--target", join(live, "agent")], { encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /DRY: .*apply-config\.ts settings/);
  assert.ok(!existsSync(live), "nothing created");
});

test("6b. fresh-machine --all bootstraps the runtime BEFORE the settings apply (no PAWPRINT_PI_PKG, mise cannot resolve)", () => {
  const home = mktmp("w6b-home");
  const live = join(home, ".pi");
  mkdirSync(join(live, "agent"), { recursive: true });
  writeFileSync(join(live, "agent", "auth.json"), "LIVE-AUTH\n");
  const bin = mktmp("w6b-bin");
  const realbin = mktmp("w6b-realbin");
  symlinkSync(realpathSync(process.execPath), join(realbin, "node"));
  const trace = join(bin, "TRACE");
  const fakeroot = join(bin, "npm-global");
  // mise: `where` fails (pi not mise-installed here); other subcommands succeed
  writeFileSync(join(bin, "mise"), '#!/bin/sh\ncase "$1" in where) exit 1;; *) echo "mise $*" >> "$TRACE";; esac\nexit 0\n');
  // npm: `root -g` answers; `install -g` materializes the package (symlink to the real one) and a pi shim
  writeFileSync(join(bin, "npm"), `#!/bin/sh
if [ "$1" = "root" ]; then echo "${fakeroot}"; exit 0; fi
echo "npm $*" >> "$TRACE"
if [ "$1" = "install" ]; then
  mkdir -p "${fakeroot}/@earendil-works"
  ln -sfn "${piPackageDir()}" "${fakeroot}/@earendil-works/pi-coding-agent"
  cat > "${bin}/pi" <<'STUB'
#!/bin/sh
echo "pi $*" >> "$TRACE"
STUB
  chmod +x "${bin}/pi"
fi
exit 0
`);
  for (const tool of ["gh", "agent-browser"]) writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} \\$*" >> "${trace}"\n`);
  for (const f of readdirSync(bin)) chmodSync(join(bin, f), 0o755);
  fakeCli(home, trace);
  const env = {
    PATH: `${bin}:${realbin}:/usr/bin:/bin`,
    HOME: home,
    GIT_DIR,
    TRACE: trace,
    CLOUDFLARE_ACCOUNT_ID: "x",
    CLOUDFLARE_GATEWAY_ID: "y",
    // deliberately NO PAWPRINT_PI_PKG: the apply must resolve via the bootstrap's install
  };
  const r = spawnSync("bash", [join(FLOW, "setup.sh"), "--all"], { encoding: "utf8", env });
  assert.equal(r.status, 0, `stderr: ${r.stderr}\nstdout: ${r.stdout}`);
  const t = readFileSync(trace, "utf8");
  const lines = t.split("\n");
  const npmInstall = lines.findIndex((l) => l.includes("npm install -g @earendil-works/pi-coding-agent"));
  const firstPiInstall = lines.findIndex((l) => l.startsWith("pi install git:"));
  assert.ok(npmInstall >= 0, "bootstrap installed pi");
  assert.ok(firstPiInstall > npmInstall, "package installs run after the bootstrap");
  const settings = JSON.parse(readFileSync(join(live, "agent", "settings.json"), "utf8"));
  const srcPackages = JSON.parse(readFileSync(join(FLOW, "agent", "settings.json"), "utf8")).packages;
  assert.deepEqual(settings.packages, srcPackages, "settings applied — resolved the bootstrapped package without PAWPRINT_PI_PKG or mise");
  assert.deepEqual(
    lines.filter((l) => l.startsWith("pi install ")),
    srcPackages.map((p: string | { source: string }) => `pi install ${typeof p === "string" ? p : p.source} --no-approve`),
    "--all installs every applied source, in declared order, into the preexisting clone",
  );
  assert.equal(readFileSync(join(live, "agent", "auth.json"), "utf8"), "LIVE-AUTH\n");
});

test("6g. missing pi runtime: --apply and managed --only refuse before ANY write; --dry-run and source-only --only still work", () => {
  const home = mktmp("w6f-home");
  const bin = mktmp("w6f-bin");
  const realbin = mktmp("w6f-realbin");
  symlinkSync(realpathSync(process.execPath), join(realbin, "node"));
  symlinkSync(realpathSync(execFileSync("which", ["jq"], { encoding: "utf8" }).trim()), join(realbin, "jq"));
  // no pi anywhere: mise/npm cannot resolve it, no pi shim on PATH, no PAWPRINT_PI_PKG
  for (const tool of ["mise", "npm"]) {
    writeFileSync(join(bin, tool), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, tool), 0o755);
  }
  const env = { PATH: `${bin}:${realbin}:/usr/bin:/bin`, HOME: home, GIT_DIR };
  const setup = (args: string[]) => spawnSync("bash", [join(FLOW, "setup.sh"), ...args], { encoding: "utf8", env });

  // --apply refuses before ANY manifest write — even the source-only files
  // that precede mcp.json in the manifest; the live tree stays byte-identical
  const live = join(mktmp("w6f-apply"), "agent");
  mkdirSync(live, { recursive: true });
  writeFileSync(join(live, "auth.json"), "LIVE-AUTH\n");
  const before = manifest(live);
  const r = setup(["--apply", "--target", live]);
  assert.notEqual(r.status, 0, "must refuse without pi's runtime");
  assert.match(r.stderr, /pi's installed package not found|PAWPRINT_PI_PKG/);
  assert.deepEqual(manifestDiff(before, manifest(live)), [], "zero manifest writes, earlier source-only files included");

  // a dedicated pin naming an uninstalled Pi refuses the same way, before any write
  mkdirSync(join(home, ".local", "share", "pi-runtime"), { recursive: true });
  writeFileSync(join(home, ".local", "share", "pi-runtime", "version"), "9.9.9\n");
  const pinned = setup(["--apply", "--target", live]);
  assert.notEqual(pinned.status, 0, "must refuse a broken dedicated pin");
  assert.match(pinned.stderr, /run: pi-update 9\.9\.9/);
  assert.deepEqual(manifestDiff(before, manifest(live)), [], "zero manifest writes with a broken pin");
  rmSync(join(home, ".local"), { recursive: true });

  // --dry-run never resolves the runtime
  const dry = setup(["--apply", "--dry-run", "--target", live]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /DRY: .*apply-config\.ts/);
  assert.deepEqual(manifestDiff(before, manifest(live)), [], "dry-run wrote nothing");

  // source-only --only: no runtime needed, current prerequisites unchanged
  const t1 = mktmp("w6f-only-src");
  const src = setup(["--target", t1, "--only", "cloak.json"]);
  assert.equal(src.status, 0, src.stderr);
  assert.ok(existsSync(join(t1, "cloak.json")));

  // --only naming a managed JSON: preflight refuses before the first SELECTED
  // write — a source-only selection listed first is not written either
  const t2 = mktmp("w6f-only-mcp");
  const managed = setup(["--target", t2, "--only", "cloak.json", "mcp.json"]);
  assert.notEqual(managed.status, 0);
  assert.match(managed.stderr, /pi's installed package not found|PAWPRINT_PI_PKG/);
  assert.deepEqual([...manifest(t2).keys()], [], "nothing selected was written");
});

// 6c–6e: package installation after a successful apply, on the DEFAULT live
// target (a synthetic HOME). `pi` and the machinery tools are PATH stubs that
// trace every invocation ($TRACE comes from the env) — no real installs, ever.
// The pinned CLI as `pi install` would leave it in the pawprint clone: `--version` answers (and
// exits) as given; anything else traces `bound-agent-browser <args>`, so PATH's stub never stands in.
const AB_VERSION = `agent-browser ${Object.values(JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).optionalDependencies as Record<string, string>)[0]}`;
function fakeCli(home: string, trace: string, version = AB_VERSION, code = 0) {
  const bin = agentBrowserBin(join(home, ".pi", "agent"));
  mkdirSync(dirname(bin), { recursive: true });
  writeFileSync(bin, `#!/bin/sh\nif [ "$1" = --version ]; then echo "${version}"; exit ${code}; fi\necho "bound-agent-browser $*" >> "${trace}"\n`);
  chmodSync(bin, 0o755);
  return bin;
}
const srcPackageEntries: (string | { source: string })[] = JSON.parse(readFileSync(join(PRINT, "settings.json"), "utf8")).packages;
const srcPackageSources = srcPackageEntries.map((p) => (typeof p === "string" ? p : p.source));
// 6b and 6c install the real package list; the cases after them need only a source whose install
// can fail (pi-stash) with one before and one after it, and no file but the settings naming them.
const INSTALL = flowFixture(new Set(["settings.json"]));
const installSources = srcPackageSources.filter((s) => /\/pawprint$|\/pi-stash@|\/pi-answer@/.test(s));
writeFileSync(join(INSTALL, "agent", "settings.json"), JSON.stringify({ packages: installSources }));
function pkgStubHome(piStub: string) {
  const home = mktmp("w6pkg");
  const bin = mktmp("w6pkg-bin");
  const trace = join(bin, "TRACE");
  writeFileSync(join(bin, "pi"), piStub);
  for (const tool of ["npm", "mise", "gh", "agent-browser"]) {
    writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} \$*" >> "$TRACE"\n`);
  }
  for (const f of readdirSync(bin)) chmodSync(join(bin, f), 0o755);
  fakeCli(home, trace);
  const env = {
    ...process.env,
    HOME: home,
    PATH: `${bin}:${process.env.PATH}`,
    TRACE: trace,
    GIT_DIR,
    PAWPRINT_PI_PKG: piPackageDir(), // the settings writer must not probe the stubbed mise/npm
  };
  return { home, live: join(home, ".pi", "agent"), trace, env };
}

test("6c. --apply on the default live target: native install of every APPLIED package, after the merge", () => {
  const repo = flowFixture();
  // the source gained a package since this target's last apply: it must be applied, then installed
  const added = "npm:@example/deployed-later";
  const src = JSON.parse(readFileSync(join(repo, "agent", "settings.json"), "utf8"));
  src.packages.push(added);
  writeFileSync(join(repo, "agent", "settings.json"), JSON.stringify(src, null, 2));
  const { live, trace, env } = pkgStubHome('#!/bin/sh\necho "pi dir=$PI_CODING_AGENT_DIR :: $*" >> "$TRACE"\n');
  mkdirSync(live, { recursive: true });
  writeFileSync(join(live, "auth.json"), "LIVE-AUTH\n");
  // an existing clone is NOT a skip reason: the native install reconciles pins
  mkdirSync(join(live, "git", "github.com", "tribble", "pawprint"), { recursive: true });
  // a live config pi ran against: runtime stamp + a package the source does not declare
  writeFileSync(join(live, "settings.json"), JSON.stringify({
    defaultModel: "live/other-model",
    lastChangelogVersion: "999.0.0",
    packages: ["git:github.com/live/unrelated"],
  }));
  const r = spawnSync("bash", [join(repo, "setup.sh"), "--apply"], { encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.ok(r.stdout.includes(`installed:    ${AB_VERSION} (${agentBrowserBin(live)})`), "the pinned CLI answered its exact version");
  for (const helper of ["pr-note", "pr-steer"]) {
    const installed = join(env.HOME, ".local", "bin", helper);
    assert.deepEqual(readFileSync(installed), readFileSync(join(REPO, "scripts", helper)));
    assert.equal(lstatSync(installed).mode & 0o777, 0o755);
    assert.equal(lstatSync(installed).isSymbolicLink(), false);
  }

  // the applied settings carry the source's list with object-form filters intact
  const applied = JSON.parse(readFileSync(join(live, "settings.json"), "utf8"));
  assert.deepEqual(applied.packages, [...srcPackageEntries, added], "applied list == source list, filters preserved");
  assert.equal(applied.lastChangelogVersion, "999.0.0", "runtime sentinel survives");
  assert.equal(readFileSync(join(live, "auth.json"), "utf8"), "LIVE-AUTH\n");

  // the installs read the APPLIED list: source-only entries appear, the
  // pre-apply live-only package does not (the merge replaced the array first)
  const lines = readFileSync(trace, "utf8").split("\n").filter(Boolean);
  const installs = lines.filter((l) => l.startsWith("pi "));
  assert.deepEqual(
    installs.map((l) => l.replace(/^pi dir=\S+ :: install /, "").replace(/ --no-approve$/, "")),
    [...srcPackageSources, added],
    "every applied source installed, in declared order",
  );
  for (const l of installs) {
    assert.ok(l.startsWith(`pi dir=${live} :: `), "PI_CODING_AGENT_DIR binds the install to the target");
    assert.match(l, / :: install \S+ --no-approve$/, "the native CLI contract, nothing else");
  }
  assert.ok(!installs.some((l) => l.includes("live/unrelated")), "a live-only package is never installed");
  assert.equal(lines.length, installs.length, "--apply runs no bootstrap and no machinery tools");
  assert.ok(r.stdout.includes("machine machinery: SKIPPED (--apply)"));
  assert.ok(!r.stdout.includes("package installation: SKIPPED"), "default-target --apply installs");
});

test("6d. a failed package install: nonzero, config stays applied, failed source + concrete retry named, later sources never attempted", () => {
  const { live, trace, env } = pkgStubHome('#!/bin/sh\necho "pi $*" >> "$TRACE"\ncase "$*" in *pi-stash*) exit 1;; esac\n');
  assert.equal(installSources.length, 3, "fixture list: one source either side of pi-stash");
  const failedSrc = installSources[1]!;
  const r = spawnSync("bash", [join(INSTALL, "setup.sh"), "--apply"], { encoding: "utf8", env });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /config applied.*incomplete/is);
  assert.ok(r.stderr.includes(failedSrc), "names the failed source");
  assert.match(r.stderr, /setup\.sh --apply/, "names the concrete retry");

  assert.deepEqual(
    readFileSync(trace, "utf8").trim().split("\n"),
    installSources.slice(0, 2).map((s) => `pi install ${s} --no-approve`),
    "stops at the FIRST failure",
  );

  // partial state is truthful: the config WAS applied, nothing rolled back, no success tail
  const applied = JSON.parse(readFileSync(join(live, "settings.json"), "utf8"));
  assert.deepEqual(applied.packages, installSources, "config applied before the failure — never rolled back");
  assert.ok(!r.stdout.includes("machine machinery: SKIPPED (--apply)") && !r.stdout.includes("Done."), "no success claim after a failed install");
});

test("6e. package installs skip truthfully: --config-only, --dry-run, non-default target", () => {
  for (const extra of [["--apply", "--config-only"], ["--all", "--dry-run"]]) {
    const { trace, env } = pkgStubHome('#!/bin/sh\necho "pi $*" >> "$TRACE"\n');
    const r = spawnSync("bash", [join(INSTALL, "setup.sh"), ...extra], { encoding: "utf8", env });
    assert.equal(r.status, 0, `${extra}: ${r.stderr}${r.stdout}`);
    assert.match(r.stdout, /package installation: SKIPPED/, extra.join(" "));
    assert.ok(!existsSync(trace), `no installer ran under ${extra.join(" ")}`);
    assert.equal(existsSync(join(env.HOME, ".local/bin/pr-note")), false);
  }
  // --apply no longer implies --config-only; a non-default target must still skip
  {
    const { trace, env } = pkgStubHome('#!/bin/sh\necho "pi $*" >> "$TRACE"\n');
    const elsewhere = join(mktmp("w6e-else"), "agent");
    const r = spawnSync("bash", [join(INSTALL, "setup.sh"), "--apply", "--target", elsewhere], { encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /package installation: SKIPPED/);
    assert.ok(!existsSync(trace), "no installer ran against a non-default target");
  }
});

test("PR helper installation refuses symlink and hardlink destinations without altering their referents", () => {
  for (const kind of ["symlink", "hardlink"]) {
    const { env } = pkgStubHome("#!/bin/sh\nexit 0\n");
    const bin = join(env.HOME, ".local/bin");
    mkdirSync(bin, { recursive: true });
    const sentinel = join(env.HOME, "sentinel");
    writeFileSync(sentinel, "keep\n");
    if (kind === "symlink") symlinkSync(sentinel, join(bin, "pr-note"));
    else linkSync(sentinel, join(bin, "pr-note"));
    const result = spawnSync("bash", [join(INSTALL, "setup.sh"), "--apply"], { encoding: "utf8", env });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, kind === "symlink" ? /symlinked path/ : /hardlinked/);
    assert.equal(readFileSync(sentinel, "utf8"), "keep\n");
  }
});

test("6h. after the package installs, setup requires the pinned CLI's exit 0 AND exact version, else stops with the reinstall retry", () => {
  // 6i starts from the third way to fail: no CLI at all
  for (const [what, version, code] of [
    ["another version", "agent-browser 0.44.0", 0],
    ["the pinned version printed by a failing run", AB_VERSION, 1],
  ] as const) {
    const { home, trace, env } = pkgStubHome('#!/bin/sh\necho "pi $*" >> "$TRACE"\n');
    fakeCli(home, trace, version, code);
    const r = spawnSync("bash", [join(INSTALL, "setup.sh"), "--apply"], { encoding: "utf8", env });
    assert.equal(r.status, 1, `${what}: ${r.stdout}`);
    assert.ok(r.stderr.includes(`config applied, but the pinned agent-browser CLI is NOT installed — expected ${AB_VERSION} at ${agentBrowserBin(join(home, ".pi", "agent"))}`), `${what}: ${r.stderr}`);
    const live = join(home, ".pi", "agent");
    assert.ok(r.stderr.includes(`retry: ${reinstallCommand(live, [join(INSTALL, "setup.sh"), "--apply", "--target", live])}   # deletes and re-clones`), `${what}: ${r.stderr}`);
    assert.match(r.stderr, /first clear what made npm skip it/, what);
    assert.equal(existsSync(join(home, ".local/bin/pr-note")), false, `${what}: stops before the helper installs`);
  }
});

test("6i. setup's printed CLI retry, run literally from another cwd in bash and fish under a conflicting PAWPRINT_TARGET and PI_CODING_AGENT_DIR, repairs only its target with its own checkout", () => {
  const fish = spawnSync("sh", ["-c", "command -v fish"], { encoding: "utf8" }).stdout.trim();
  const rel = agentBrowserBin("/X").slice(3);   // the pinned binary under an agent dir
  // fixture pi: `remove` marks the dir; a later pawprint `install` there puts back a working CLI
  const stub = `#!/bin/sh
echo "pi dir=$PI_CODING_AGENT_DIR :: $*" >> "$TRACE"
case "$1 $2" in
  "remove git:github.com/tribble/pawprint") : > "$PI_CODING_AGENT_DIR/.removed";;
  "install git:github.com/tribble/pawprint") if [ -e "$PI_CODING_AGENT_DIR/.removed" ]; then
    mkdir -p "$(dirname "$PI_CODING_AGENT_DIR/${rel}")"; printf '#!/bin/sh\\necho "${AB_VERSION}"\\n' > "$PI_CODING_AGENT_DIR/${rel}"; chmod 755 "$PI_CODING_AGENT_DIR/${rel}"; fi;;
esac
`;
  const { trace, env } = pkgStubHome(stub);
  const home = join(mktmp("w6i-home"), "h\\o'me");   // the intended target's path holds a literal backslash
  const live = join(home, ".pi", "agent");
  mkdirSync(live, { recursive: true });
  const sentinel = join(mktmp("w6i-other"), "agent");
  mkdirSync(sentinel, { recursive: true });
  writeFileSync(join(sentinel, "settings.json"), "SENTINEL\n");
  const cwd = mktmp("w6i-cwd");   // the retry runs from here, next to a read-back decoy setup.sh
  writeFileSync(join(cwd, "setup.sh"), '#!/bin/sh\necho "decoy $*" > "$(dirname "$0")/DECOY-RAN"\n');
  chmodSync(join(cwd, "setup.sh"), 0o755);
  const [sentinelBefore, cwdBefore] = [manifest(sentinel), manifest(cwd)];
  const other = { ...env, HOME: home, PAWPRINT_TARGET: sentinel, PI_CODING_AGENT_DIR: sentinel };
  // relative invocation, with bash's xpg_echo on (echo would expand the retry's backslashes)
  const first = spawnSync("bash", ["-O", "xpg_echo", "./setup.sh", "--apply", "--target", live], { encoding: "utf8", env: other, cwd: INSTALL });
  assert.equal(first.status, 1, first.stdout + first.stderr);
  assert.ok(first.stderr.includes(`config applied, but the pinned agent-browser CLI is NOT installed — expected ${AB_VERSION} at ${agentBrowserBin(live)}`), first.stderr);
  const retry = /^retry: (.*?) {3}# /m.exec(first.stderr)?.[1];
  assert.equal(retry, reinstallCommand(live, [join(INSTALL, "setup.sh"), "--apply", "--target", live]), first.stderr);
  for (const shell of ["bash", ...(fish ? [fish] : [])]) {
    // back to the state the failed run left: config applied, no CLI, no removal yet
    rmSync(agentBrowserBin(live), { force: true });
    rmSync(join(live, ".removed"), { force: true });
    writeFileSync(trace, "");
    const r = spawnSync(shell, [...(shell === "bash" ? [] : ["--no-config"]), "-c", retry!], { encoding: "utf8", env: other, cwd });
    assert.equal(r.status, 0, `${shell}: ${retry}\n${r.stdout}${r.stderr}`);
    assert.ok(r.stdout.includes(`installed:    ${AB_VERSION} (${agentBrowserBin(live)})`), r.stdout);
    const pi = readFileSync(trace, "utf8").split("\n").filter((l) => l.startsWith("pi "));
    assert.ok(pi.length > 2 && pi.every((l) => l.startsWith(`pi dir=${live} :: `)), pi.join("\n"));
    assert.deepEqual(manifestDiff(sentinelBefore, manifest(sentinel)), [], `${shell}: the other agent dir is untouched`);
    assert.deepEqual(manifestDiff(cwdBefore, manifest(cwd)), [], `${shell}: the decoy setup.sh never ran`);
  }
});

test("6f. --all package failure: the printed retry preserves --all; following it runs the remaining machinery, no false completion", () => {
  // pi fails on pi-stash exactly once (marker file): the retry succeeds
  const { trace, env } = pkgStubHome(
    '#!/bin/sh\necho "pi $*" >> "$TRACE"\ncase "$*" in *pi-stash*) [ -f "${TRACE}.failed-once" ] || { touch "${TRACE}.failed-once"; exit 1; } ;; esac\n',
  );
  const allEnv = { ...env, CLOUDFLARE_ACCOUNT_ID: "x", CLOUDFLARE_GATEWAY_ID: "y" };
  const failed = spawnSync("bash", [join(INSTALL, "setup.sh"), "--all"], { encoding: "utf8", env: allEnv });
  assert.equal(failed.status, 1, failed.stdout);
  assert.match(failed.stderr, /package installation INCOMPLETE/);
  const retry = /retry: (\S+) (--\w+)/.exec(failed.stderr);
  assert.ok(retry, "a concrete retry is printed");
  assert.equal(retry![2], "--all", "the retry preserves --all — --apply would drop the remaining bootstrap/machinery");
  assert.ok(!failed.stdout.includes("Done."), "no false completion");
  const before = readFileSync(trace, "utf8");
  assert.ok(before.includes("pi install"), "package installs ran before the failure");
  assert.ok(!before.includes("agent-browser") && !/^gh /m.test(before), "machinery past the failure point never ran");

  // follow the printed retry literally: the remaining machinery runs, the run completes
  const retried = spawnSync("bash", [retry![1]!, retry![2]!], { encoding: "utf8", env: allEnv });
  assert.equal(retried.status, 0, retried.stderr + retried.stdout);
  assert.match(retried.stdout, /Done\./);
  const after = readFileSync(trace, "utf8");
  assert.match(after, /^bound-agent-browser install$/m, "retry ran the remaining machinery (the pinned CLI's browser download)");
  assert.doesNotMatch(after, /^agent-browser /m, "never the agent-browser on PATH");
  assert.ok(after.includes("gh extension install"), "retry ran the remaining machinery (gh)");
});

test("12c. --only on the default live target overwrites WITHOUT backups (never copies live files)", () => {
  const home = mktmp("w12c");
  const live = join(home, ".pi", "agent");
  mkdirSync(live, { recursive: true });
  writeFileSync(join(live, "AGENTS.md"), "live drift\n");
  const r = spawnSync("bash", [join(REPO, "setup.sh"), "--only", "AGENTS.md"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, GIT_DIR },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(live, "AGENTS.md"), "utf8"), readFileSync(join(PRINT, "AGENTS.md"), "utf8"), "source wins");
  assert.ok(!readdirSync(live).some((f) => f.includes(".bak-pawprint-")), "no backup of a live file");
});

test("3f. path aliases cannot bypass the guards: trailing slash, /., case alias, locked-worktree root", () => {
  // trailing slash on a SYMLINKED target dir — `-L "dir/"` follows the link; the guard must not
  {
    const live = join(mktmp("w3f"), "pi");
    const elsewhere = join(mktmp("w3f-out"), "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    symlinkSync(elsewhere, live);
    const r = flowSetup(["--only", "cloak.json", "--target", live + "/"]);
    assert.notEqual(r.status, 0, "trailing slash must not bypass the symlink guard");
    assert.match(r.stderr, /symlinked path component/);
    assert.deepEqual(readdirSync(elsewhere), [], "nothing written through the link");
  }
  // git-linked live under aliased spellings (review: agent/. applied while .git remained)
  {
    const live = join(mktmp("w3f-git"), "pi");
    mkdirSync(join(live, "agent"), { recursive: true });
    writeFileSync(join(live, "agent", "auth.json"), "SENTINEL");
    execFileSync("git", ["init", "-q", live]);
    // string concatenation, not path.join: join() would normalize the aliases away
    for (const spelling of [`${live}/agent/.`, `${live}/agent/`]) {
      const r = flowSetup(["--apply", "--target", spelling]);
      assert.equal(r.status, 1, spelling);
      assert.match(r.stderr, /still git-linked/);
    }
    // a '..' spelling never reaches the git-link check: refused at the door
    const dd = flowSetup(["--apply", "--target", `${live}/agent/../agent`]);
    assert.equal(dd.status, 2);
    assert.match(dd.stderr, /'\.\.'.*without \.\./);
    assert.equal(readFileSync(join(live, "agent", "auth.json"), "utf8"), "SENTINEL", "refusal wrote nothing");
  }
  // an existing LOCKED worktree root (.git is a gitfile) under an aliased target
  {
    const live = join(mktmp("w3f-wt"), "pi");
    const repo = mktmp("w3f-repo");
    git(repo, "init", "-q");
    git(repo, "commit", "-q", "--no-verify", "--allow-empty", "-m", "fixture");
    git(repo, "worktree", "add", "-q", "--lock", "--detach", live);
    mkdirSync(join(live, "agent"));
    writeFileSync(join(live, "agent", "auth.json"), "SENTINEL");
    const r = flowSetup(["--apply", "--target", `${live}/agent/.`]);
    assert.equal(r.status, 1, "aliased target on a locked worktree must still refuse");
    assert.match(r.stderr, /still git-linked/);
  }
  // case alias on a case-insensitive filesystem: git-link detection goes through the FS
  {
    const live = join(mktmp("w3f-case"), "Pi");
    mkdirSync(join(live, "AGENT"), { recursive: true });
    execFileSync("git", ["init", "-q", live]);
    const aliased = join(live.toLowerCase(), "agent");
    if (existsSync(aliased)) {
      const r = flowSetup(["--apply", "--target", aliased]);
      assert.equal(r.status, 1, "case alias must not bypass git-link detection");
      assert.match(r.stderr, /still git-linked/);
    }
  }
});

test("3h. a symlinked config ROOT (~/.pi) is refused, not silently followed", () => {
  const home = mktmp("w3h");
  const real = join(home, "real");
  mkdirSync(join(real, "agent"), { recursive: true });
  symlinkSync(real, join(home, ".pi"));
  const r = flowSetup(["--only", "cloak.json", "--target", join(home, ".pi", "agent")]);
  assert.notEqual(r.status, 0, "symlinked config root refused");
  assert.match(r.stderr + r.stdout, /REFUSED:.*symlinked path component/);
  assert.deepEqual(readdirSync(join(real, "agent")), [], "nothing written through the root link");
});

test("12d. the no-backup policy keys on the real live directory, not its spelling", () => {
  const home = mktmp("w12d");
  const live = join(home, ".pi", "agent");
  mkdirSync(live, { recursive: true });
  const source = readFileSync(join(PRINT, "AGENTS.md"), "utf8");
  const spellings = [
    `${live}/`,
    `${home}/.pi/./agent`,
    `${home}/.pi/agent/.`,
  ];
  const caseAlias = `${home}/.PI/AGENT`;
  if (existsSync(caseAlias)) spellings.push(caseAlias);
  for (const t of spellings) {
    writeFileSync(join(live, "AGENTS.md"), "live drift\n");
    const r = spawnSync("bash", [join(REPO, "setup.sh"), "--only", "AGENTS.md", "--target", t], {
      encoding: "utf8",
      env: { ...process.env, HOME: home, GIT_DIR },
    });
    assert.equal(r.status, 0, `${t}: ${r.stderr}`);
    assert.equal(readFileSync(join(live, "AGENTS.md"), "utf8"), source, `${t} applied to the real live dir`);
    assert.ok(!readdirSync(live).some((f) => f.includes(".bak-pawprint-")), `no backup via ${t}`);
  }
  // relative spelling, resolved against the caller's cwd
  writeFileSync(join(live, "AGENTS.md"), "live drift\n");
  const rel = spawnSync("bash", [join(REPO, "setup.sh"), "--only", "AGENTS.md"], {
    encoding: "utf8",
    cwd: join(home, ".pi"),
    env: { ...process.env, HOME: home, GIT_DIR, PAWPRINT_TARGET: "agent" },
  });
  assert.equal(rel.status, 0, rel.stderr);
  assert.equal(readFileSync(join(live, "AGENTS.md"), "utf8"), source, "relative spelling applied to the real live dir");
  assert.ok(!readdirSync(live).some((f) => f.includes(".bak-pawprint-")), "no backup via the relative spelling");

  // a '..' spelling is refused outright (deliberate safe refusal — lexical
  // collapse through a symlink would silently pick a different directory)
  writeFileSync(join(live, "AGENTS.md"), "live drift\n");
  const dd = spawnSync("bash", [join(REPO, "setup.sh"), "--only", "AGENTS.md", "--target", `${home}/.pi/x/../agent`], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, GIT_DIR },
  });
  assert.equal(dd.status, 2);
  assert.match(dd.stderr, /'\.\.'.*without \.\./);
  assert.equal(readFileSync(join(live, "AGENTS.md"), "utf8"), "live drift\n", "refusal wrote nothing");
});

test("12f. no-backup identity follows a symlinked live dir (BSD stat lstats by default)", () => {
  const home = mktmp("w12f");
  const real = join(home, "realagent");
  mkdirSync(join(home, ".pi"), { recursive: true });
  mkdirSync(real, { recursive: true });
  symlinkSync(real, join(home, ".pi", "agent")); // ~/.pi/agent → the real dir
  writeFileSync(join(real, "AGENTS.md"), "live drift\n");
  const r = spawnSync("bash", [join(REPO, "setup.sh"), "--only", "AGENTS.md", "--target", real], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, GIT_DIR },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(real, "AGENTS.md"), "utf8"), readFileSync(join(PRINT, "AGENTS.md"), "utf8"), "source wins");
  assert.ok(!readdirSync(real).some((f) => f.includes(".bak-pawprint-")), "a symlink alias of the live dir is still the live dir — no backup");
});

test("12g. a failing stat makes identity UNKNOWN: --only aborts — no backup, no copy, live bytes preserved", () => {
  const home = mktmp("w12g");
  const live = join(home, ".pi", "agent");
  mkdirSync(live, { recursive: true });
  const drift = "live drift\n";
  writeFileSync(join(live, "AGENTS.md"), drift);
  // a case alias differs as a STRING, so identity falls through to stat
  const caseAlias = join(home, ".PI", "AGENT");
  if (!existsSync(caseAlias)) return; // case-sensitive volume: the alias scenario is moot
  const bin = mktmp("w12g-bin");
  writeFileSync(join(bin, "stat"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(bin, "stat"), 0o755);
  const r = spawnSync("bash", [join(REPO, "setup.sh"), "--only", "AGENTS.md", "--target", caseAlias], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, GIT_DIR, PATH: `${bin}:${process.env.PATH}` },
  });
  assert.notEqual(r.status, 0, "identity error must abort the copy");
  assert.match(r.stderr, /cannot confirm/);
  assert.equal(readFileSync(join(live, "AGENTS.md"), "utf8"), drift, "live file untouched");
  assert.ok(!readdirSync(live).some((f) => f.includes(".bak-pawprint-")), "no prohibited backup of a live file");
});

test("12h. newline-HOME with the live dir symlinked: identity error aborts — no backup, bytes preserved", () => {
  const scratch = mktmp("w12h");
  const home = join(scratch, "ho\nme"); // HOME itself contains a newline
  const real = join(scratch, "realagent"); // the newline-free real live dir, passed as --target
  mkdirSync(join(home, ".pi"), { recursive: true });
  mkdirSync(real, { recursive: true });
  symlinkSync(real, join(home, ".pi", "agent")); // ~/.pi/agent → real
  const drift = "live drift\n";
  writeFileSync(join(real, "AGENTS.md"), drift);
  const r = spawnSync("bash", [join(REPO, "setup.sh"), "--only", "AGENTS.md", "--target", real], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, GIT_DIR },
  });
  assert.notEqual(r.status, 0, "identity error must abort the copy");
  assert.match(r.stderr, /newline|cannot confirm/);
  assert.equal(readFileSync(join(real, "AGENTS.md"), "utf8"), drift, "live file untouched");
  assert.ok(!readdirSync(real).some((f) => f.includes(".bak-pawprint-")), "no prohibited backup of a live file");
});

test("3i. a literal wildcard in --target is never glob-expanded against the checkout", () => {
  const scratch = mktmp("w3i");
  const literal = join(scratch, "a*"); // quoted argv: a directory literally named a*
  const r = flowSetup(["--only", "AGENTS.md", "--target", join(literal, "agent")]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(literal, "agent", "AGENTS.md")), "files landed in the literal a* dir");
  assert.ok(!existsSync(join(scratch, "agent")), "never expanded to the checkout's agent/ match");
});

test("3j. an empty --target (flag or env) is refused at the door — never the caller's cwd", () => {
  const scratch = mktmp("w3j");
  const cwd = join(scratch, "cwd");   // nested: a failed guard sends ../elsewhere into scratch, not the checkout
  mkdirSync(cwd);
  writeFileSync(join(cwd, "AGENTS.md"), "sentinel\n");
  const r = flowSetup(["--apply", "--target", ""], { cwd });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /empty --target/);
  assert.deepEqual(readdirSync(cwd).sort(), ["AGENTS.md"], "nothing applied into the caller's cwd");
  assert.equal(readFileSync(join(cwd, "AGENTS.md"), "utf8"), "sentinel\n");
  const env = flowSetup(["--apply"], { cwd, env: { PAWPRINT_TARGET: "../elsewhere" } });
  assert.equal(env.status, 2);
  assert.match(env.stderr, /'\.\.'.*without \.\./);
  assert.deepEqual(readdirSync(cwd).sort(), ["AGENTS.md"], "env refusal wrote nothing either");
  assert.deepEqual(readdirSync(scratch), ["cwd"], "nothing written to the ../elsewhere sibling");
});

test("3k. a newline in --target is refused at the door — never truncated to the prefix", () => {
  // read -ra stops at the first newline: '<applied>/agent\nignored' used to
  // normalize to the applied live dir itself — applied to / validated as a
  // directory the caller never named.
  const wrongPrefix = join(mktmp("w3k"), "pi", "agent"); // what the truncation resolves to
  mkdirSync(wrongPrefix, { recursive: true });
  writeFileSync(join(wrongPrefix, "AGENTS.md"), "prefix sentinel\n");
  const requested = `${wrongPrefix}\nignored`;        // the path actually requested
  mkdirSync(requested, { recursive: true });
  writeFileSync(join(requested, "AGENTS.md"), "requested sentinel\n");

  const flag = flowSetup(["--apply", "--target", requested]);
  assert.equal(flag.status, 2, flag.stderr);
  assert.match(flag.stderr, /newline/);
  const env = flowSetup(["--apply"], { env: { PAWPRINT_TARGET: requested } });
  assert.equal(env.status, 2, env.stderr);
  assert.match(env.stderr, /newline/);
  assert.equal(readFileSync(join(wrongPrefix, "AGENTS.md"), "utf8"), "prefix sentinel\n", "wrong-prefix live dir untouched");
  assert.equal(readFileSync(join(requested, "AGENTS.md"), "utf8"), "requested sentinel\n", "requested path untouched");

  const v = spawnSync("bash", [join(FLOW, "scripts", "validate.sh"), "--target", requested], {
    encoding: "utf8",
    env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: "SENTINEL-ACCOUNT-9f8", CLOUDFLARE_GATEWAY_ID: "SENTINEL-GATEWAY-2b7" },
  });
  assert.equal(v.status, 2, v.stdout);
  assert.match(v.stderr, /newline/);
  assert.doesNotMatch(v.stdout, /VALID/, "validate must never VALIDate the truncated prefix");
});

test("3l. a relative target from a newline-containing cwd is refused — the composed path is never truncated", () => {
  // 'agent' has no newline, so the raw-target refusal passes; normalize_dir
  // then prepends the caller's cwd ('<scratch>/prefix\nsuffix') and read
  // truncated the composed path to the wrong prefix.
  const scratch = mktmp("w3l");
  const wrongPrefix = join(scratch, "prefix"); // the truncation result
  mkdirSync(wrongPrefix);
  writeFileSync(join(wrongPrefix, "AGENTS.md"), "prefix sentinel\n");
  const cwd = join(scratch, "prefix\nsuffix"); // the caller's cwd holds the newline
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, "marker.txt"), "requested sentinel\n");

  const flag = flowSetup(["--apply", "--target", "agent"], { cwd });
  assert.equal(flag.status, 2, flag.stderr);
  assert.match(flag.stderr, /newline/);
  assert.equal(readFileSync(join(wrongPrefix, "AGENTS.md"), "utf8"), "prefix sentinel\n", "wrong-prefix live dir untouched");
  assert.equal(readFileSync(join(cwd, "marker.txt"), "utf8"), "requested sentinel\n");
  assert.ok(!existsSync(join(cwd, "agent")), "nothing applied at the requested path");

  const v = spawnSync("bash", [join(FLOW, "scripts", "validate.sh"), "--target", "agent"], {
    encoding: "utf8",
    cwd,
    env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: "SENTINEL-ACCOUNT-9f8", CLOUDFLARE_GATEWAY_ID: "SENTINEL-GATEWAY-2b7" },
  });
  assert.equal(v.status, 2, v.stdout);
  assert.match(v.stderr, /newline/);
  assert.doesNotMatch(v.stdout, /VALID/, "validate must never VALIDate the truncated prefix");
});

test("12e. a missing or invalid selected source refuses — no success without application", () => {
  const repo = flowFixture();
  const source = (f: string) => join(repo, "agent", f);
  rmSync(source("settings.json"));
  mkdirSync(source("settings.json"));   // a directory
  for (const f of ["mcp.json", "cloak.json"]) {   // dangling symlinks: json side and copy side
    rmSync(source(f));
    symlinkSync(source("nowhere"), source(f));
  }
  rmSync(source("AGENTS.md"));   // missing entirely
  for (const [file, reason, ...also] of [
    // the browser binding comes along, or its own prerequisite would refuse settings.json first
    ["settings.json", "source is missing or not a regular file", "extensions/agent-browser-cli.ts"],
    ["mcp.json", "source is missing or not a regular file"],
    ["cloak.json", "symlinked path component"],
    ["AGENTS.md", "source is missing or not a regular file"],
  ] as const) {
    const live = join(mktmp("w12e"), "agent");
    const r = flowSetup(["--target", live, "--only", file, ...also], { repo });
    assert.notEqual(r.status, 0, `${file} refuses`);
    assert.match(r.stderr, new RegExp(`^REFUSED: +${file} — ${reason}`, "m"));
    assert.ok(!existsSync(join(live, file)), `${file}: nothing applied`);
  }
});
