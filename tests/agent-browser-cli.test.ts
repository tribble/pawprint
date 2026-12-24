// agent/extensions/agent-browser-cli.ts: binds the browser wrapper to the pinned CLI in the pawprint
// clone's node_modules and per-root ephemeral browsers. A recognized mode and an absolute binary
// override win; empty, whitespace, unknown or relative values fall back with a warning; a missing
// binary stays bound.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePi, makeCtx } from "./harness.mjs";
import agentBrowserCli, { agentBrowserBin, EPHEMERAL_RULES, missingCliHelp, privateCliRepair, reinstallCommand, shellArgs } from "../agent/extensions/agent-browser-cli.ts";

const REPO = join(import.meta.dirname, "..");
const KEYS = ["PI_AGENT_BROWSER_BIN", "PI_AGENT_BROWSER_MODE"] as const;
// The extension derives the agent dir from its own path; from the checkout that is <repo>/agent, with no clone.
const expected = agentBrowserBin(join(REPO, "agent"));
const help = missingCliHelp(expected, join(REPO, "agent"));
const missingNote = `warning: ${help}`;
const overrideHelp = (bin: string) => `agent-browser CLI missing at ${bin}, set by PI_AGENT_BROWSER_BIN. Fix that path, or unset PI_AGENT_BROWSER_BIN to use pawprint's pinned CLI.`;

/** The path agentBrowserBin binds under /a on another platform. */
function binOn(platform: string, arch: string) {
  const saved = { platform: process.platform, arch: process.arch };
  const pose = (as: object) => { for (const [k, value] of Object.entries(as)) Object.defineProperty(process, k, { ...Object.getOwnPropertyDescriptor(process, k), value }); };
  pose({ platform, arch });
  try { return agentBrowserBin("/a"); } finally { pose(saved); }
}

async function boot(env: Partial<Record<(typeof KEYS)[number], string>>) {
  const saved = KEYS.map((k) => [k, process.env[k]] as const);
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  try {
    const pi = makePi();
    agentBrowserCli(pi);
    const ctx = makeCtx();
    await pi.emit("session_start", {}, ctx);
    return { bin: process.env.PI_AGENT_BROWSER_BIN, mode: process.env.PI_AGENT_BROWSER_MODE, notes: (ctx.notes as { msg: string; level: string }[]).map((n) => `${n.level}: ${n.msg}`) };
  } finally {
    for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

test("defaults: ephemeral mode and the pinned platform package in the agent dir's pawprint clone; a missing binary stays bound and warns", async () => {
  assert.ok(expected.startsWith(join(REPO, "agent", "git", "github.com", "tribble", "pawprint", "node_modules", "@agent-browser")), expected);
  const missing = await boot({});
  assert.equal(missing.bin, expected);
  assert.equal(missing.mode, "ephemeral");
  assert.deepEqual(missing.notes, [missingNote]);
});

test("each supported platform binds its own exact upstream package, pinned and locked with integrity and no install script", () => {
  const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(join(REPO, "package-lock.json"), "utf8"));
  const pins: Record<string, string> = pkg.optionalDependencies;
  const want = { "darwin-arm64": ["darwin", "arm64"], "darwin-x64": ["darwin", "x64"], "linux-arm64-gnu": ["linux", "arm64", "glibc"], "linux-x64-gnu": ["linux", "x64", "glibc"] };
  assert.deepEqual(Object.keys(pins).sort(), Object.keys(want).map((k) => `@agent-browser/cli-${k}`).sort());
  assert.equal(new Set(Object.values(pins)).size, 1, "one version for every platform");
  assert.match(Object.values(pins)[0]!, /^\d+\.\d+\.\d+$/, "exact version");
  assert.equal(pkg.dependencies?.["agent-browser"], undefined, "not the npm launcher, whose postinstall can download an unlocked binary");
  assert.deepEqual(lock.packages[""].optionalDependencies, pins);
  for (const [key, [os, cpu, libc]] of Object.entries(want)) {
    const entry = lock.packages[`node_modules/@agent-browser/cli-${key}`];
    assert.equal(entry.version, Object.values(pins)[0]);
    assert.equal(entry.resolved, `https://registry.npmjs.org/@agent-browser/cli-${key}/-/cli-${key}-${entry.version}.tgz`);
    assert.match(entry.integrity, /^sha512-/);
    assert.deepEqual([entry.optional, entry.os, entry.cpu, entry.libc, entry.hasInstallScript], [true, [os], [cpu], libc && [libc], undefined], key);
    assert.equal(binOn(os!, cpu!), `/a/git/github.com/tribble/pawprint/node_modules/@agent-browser/cli-${key}/bin/agent-browser`);
  }
});

test("an existing absolute override binds without a warning", async () => {
  const bin = join(mkdtempSync(join(tmpdir(), "ab-cli-")), "agent-browser");
  writeFileSync(bin, "#!/bin/sh\n");
  chmodSync(bin, 0o755);
  assert.deepEqual(await boot({ PI_AGENT_BROWSER_BIN: bin }), { bin, mode: "ephemeral", notes: [] });
});

test("recognized modes and an absolute binary override are kept", async () => {
  for (const mode of ["shared", "auto-connect", "profile", "ephemeral"]) {
    const got = await boot({ PI_AGENT_BROWSER_BIN: "/opt/custom/agent-browser", PI_AGENT_BROWSER_MODE: mode });
    assert.equal(got.mode, mode);
    assert.equal(got.bin, "/opt/custom/agent-browser");
    assert.deepEqual(got.notes, [`warning: ${overrideHelp("/opt/custom/agent-browser")}`], "override: names the variable, not pawprint's reinstall");
  }
});

test("empty, whitespace or unknown modes fall back to ephemeral with a warning, never upstream's shared default", async () => {
  for (const mode of ["", "  ", "Ephemeral", " shared", "sharde"]) {
    const got = await boot({ PI_AGENT_BROWSER_MODE: mode });
    assert.equal(got.mode, "ephemeral", JSON.stringify(mode));
    assert.deepEqual(got.notes, [`warning: agent-browser: PI_AGENT_BROWSER_MODE=${JSON.stringify(mode)} is not a browser mode (shared, auto-connect, profile, ephemeral); using ephemeral`, missingNote]);
  }
});

test("empty, whitespace or relative binary overrides fall back to the private binary with a warning, never PATH", async () => {
  for (const bin of ["", "   ", "agent-browser", "./bin/agent-browser", "node_modules/.bin/agent-browser"]) {
    const got = await boot({ PI_AGENT_BROWSER_BIN: bin });
    assert.equal(got.bin, expected, JSON.stringify(bin));
    assert.equal(got.mode, "ephemeral");
    assert.deepEqual(got.notes, [`warning: agent-browser: PI_AGENT_BROWSER_BIN=${JSON.stringify(bin)} is not an absolute path; using ${expected}`, missingNote]);
  }
});

// pi-agent-browser-native v0.9.57 guidance.ts, verbatim.
const UPSTREAM_SNIPPET = "Control a real browser via native `agent-browser` CLI commands (persistent shared auth by default, native screenshots, batch via stdin).";
const UPSTREAM_RULES = [
  "Use `agent_browser` instead of shelling out to `agent-browser` via bash; pass raw CLI tokens in `args` and multi-line JS or batch JSON arrays in `stdin`.",
  "Prefer `snapshot -i` to inspect interactive `@eN` refs, `batch --bail` (with a JSON array of argv arrays in `stdin`) to combine multi-step flows, and `eval --stdin` for JS.",
  "Screenshots attach directly as images so you can inspect rendered UI; pass `outputPath` when saving large text or JSON to disk.",
  'By default, your session shares persistent auth (cookies/storage/IndexedDB) in its own isolated tab; use `sessionMode: "fresh"` for clean unauthenticated QA or `--state`/`--allowed-domains` runs.',
  "If a site requires interactive login or MFA, ask the user to run `/browser-auth <url>` (or `pi-agent-browser auth <url>`) once so all agents share the authenticated session.",
];
const promptOptions = () => ({ toolSnippets: { agent_browser: UPSTREAM_SNIPPET, read: "Read files" }, toolGuidelines: { agent_browser: [...UPSTREAM_RULES], read: ["Use read."] } });

async function run(env: Partial<Record<(typeof KEYS)[number], string>>, fn: (pi: ReturnType<typeof makePi>) => Promise<void>) {
  const saved = KEYS.map((k) => [k, process.env[k]] as const);
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  try {
    const pi = makePi();
    agentBrowserCli(pi);
    await fn(pi);
  } finally {
    for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

test("ephemeral mode: the prompt drops shared-login guidance for in-root sign-in, idempotently; other modes keep upstream's", async () => {
  await run({}, async (pi) => {
    const event = { systemPromptOptions: promptOptions() };
    await pi.emit("before_agent_start", event, makeCtx());
    await pi.emit("before_agent_start", event, makeCtx());
    const o = event.systemPromptOptions;
    assert.deepEqual(o.toolGuidelines.agent_browser, [...UPSTREAM_RULES.slice(0, 3), ...EPHEMERAL_RULES]);
    assert.ok(!o.toolGuidelines.agent_browser.some((r) => r.includes("/browser-auth <url>") || r.includes("shares persistent auth")));
    assert.match(o.toolGuidelines.agent_browser.join("\n"), /run `close`, then `--headed open <url>`, ask the user to sign in/);
    assert.equal(o.toolSnippets.agent_browser, "Control a real browser via native `agent-browser` CLI commands (ephemeral per-root browser, native screenshots, batch via stdin).");
    assert.deepEqual([o.toolSnippets.read, o.toolGuidelines.read], ["Read files", ["Use read."]]);
  });
  await run({ PI_AGENT_BROWSER_MODE: "shared" }, async (pi) => {
    const event = { systemPromptOptions: promptOptions() };
    await pi.emit("before_agent_start", event, makeCtx());
    assert.deepEqual(event.systemPromptOptions, promptOptions());
  });
  await run({}, async (pi) => {
    const event = { systemPromptOptions: { toolSnippets: {}, toolGuidelines: {} } };
    await pi.emit("before_agent_start", event, makeCtx());
    assert.deepEqual(event.systemPromptOptions, { toolSnippets: {}, toolGuidelines: {} }, "inactive tool: nothing added");
  });
});

test("a missing binary's tool error names the agent dir's reinstall (private) or the variable (override), not a global install; other results pass", async () => {
  const upstream = (bin: string) => [{ type: "text", text: `Could not find "${bin}" on PATH. Install it with: npm install -g agent-browser` }];
  await run({}, async (pi) => {
    const [patch] = await pi.emit("tool_result", { toolName: "agent_browser", isError: true, content: upstream(expected) }, makeCtx());
    assert.deepEqual(patch, { content: [{ type: "text", text: help }] });
    assert.ok(help.includes(`env PI_CODING_AGENT_DIR=${join(REPO, "agent")} pi remove git:github.com/tribble/pawprint && env PI_CODING_AGENT_DIR=${join(REPO, "agent")} pi install git:github.com/tribble/pawprint`), help);
    assert.deepEqual(await pi.emit("tool_result", { toolName: "bash", isError: true, content: upstream(expected) }, makeCtx()), [undefined]);
    assert.deepEqual(await pi.emit("tool_result", { toolName: "agent_browser", isError: false, content: [{ type: "text", text: "agent-browser 0.45.0" }] }, makeCtx()), [undefined]);
  });
  await run({ PI_AGENT_BROWSER_BIN: "/opt/custom/agent-browser" }, async (pi) => {
    const [patch] = await pi.emit("tool_result", { toolName: "agent_browser", isError: true, content: upstream("/opt/custom/agent-browser") }, makeCtx());
    assert.deepEqual(patch, { content: [{ type: "text", text: overrideHelp("/opt/custom/agent-browser") }] });
  });
});

// Path data a printed command must carry literally in bash and fish: spaces, apostrophes, dollars, globs,
// tildes, leading dashes and backslashes (single, doubled, before an apostrophe, trailing).
const ODD = ["/plain/agent", "/with space/it's $HOME/agent", "/b\\s/two\\\\x/q\\'t/*~/-d/end\\", "''", "~"];
const fish = spawnSync("sh", ["-c", "command -v fish"], { encoding: "utf8" }).stdout.trim();
const shells = ["bash", ...(fish ? [fish] : [])];

test(`printed commands are literal argv in ${shells.join(" and ")}: the agent dir reaches pi, then the re-run argv, exactly`, () => {
  const bin = mkdtempSync(join(tmpdir(), "ab-pi-"));
  writeFileSync(join(bin, "pi"), '#!/bin/sh\nprintf "%s|%s\\n" "$PI_CODING_AGENT_DIR" "$*"\n');
  const rerun = join(bin, "re run's $x\\");   // the setup path itself
  writeFileSync(rerun, '#!/bin/sh\nfor a in "$0" "$@"; do printf "[%s]" "$a"; done; echo\n');
  for (const f of [join(bin, "pi"), rerun]) chmodSync(f, 0o755);
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: bin, XDG_CONFIG_HOME: bin, PI_CODING_AGENT_DIR: "/someone/else", PAWPRINT_TARGET: "/someone/else" };
  for (const shell of shells) for (const dir of ODD) {
    const cmd = reinstallCommand(dir, [rerun, "--apply", "--target", dir])!;
    const r = spawnSync(shell, [...(shell === "bash" ? [] : ["--no-config"]), "-c", cmd], { encoding: "utf8", env });
    assert.equal(r.status, 0, `${shell} ${cmd}: ${r.stderr}`);
    assert.equal(r.stdout, `${dir}|remove git:github.com/tribble/pawprint\n${dir}|install git:github.com/tribble/pawprint\n[${rerun}][--apply][--target][${dir}]\n`, `${shell}: ${cmd}`);
  }
});

test("a path with a control character gets no command; a dollar pattern in the path stays literal in the repair", async () => {
  assert.equal(reinstallCommand("/a\nb"), undefined);
  assert.equal(shellArgs(["ok", "tab\there"]), undefined);
  assert.match(missingCliHelp("/a\nb/x", "/a\nb"), /its path has a control character, so run `pi remove git:github\.com\/tribble\/pawprint`, then `pi install/);
  const bin = "/d/$&/$'/$`/agent-browser";
  const content = [{ type: "text", text: `Could not find "${bin}" on PATH. Install it with: npm install -g agent-browser` }];
  assert.deepEqual(privateCliRepair(content, bin, `missing ${bin}`), [{ type: "text", text: `missing ${bin}` }]);
});
