// agent-browser-cli.ts — binds pi-agent-browser-native to pawprint's pinned CLI and per-root browsers.
// Applied to <agent-dir>/extensions (auto-discovered), so the binding holds even when the pawprint
// package clone is missing: the wrapper then fails naming the private path, never PATH or shared mode.
// The CLI is the exact upstream platform package pawprint's package.json pins as an optional
// dependency; `pi install git:github.com/tribble/pawprint` installs it into the clone's node_modules.
// The wrapper reads PI_AGENT_BROWSER_BIN and PI_AGENT_BROWSER_MODE from process.env on every call,
// so load order does not matter. Both are fixed once at startup: a recognized mode and an absolute
// binary override win; anything else falls back to ephemeral and the private binary, with a warning.
// The wrapper's own prompt and missing-binary error assume shared mode and a global install; in
// ephemeral mode with the private binary, the two corrections below replace exactly those texts.
// Pure apart from `import type`: setup.sh runs it with plain node to print the bound path.
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// pi-agent-browser-native VALID_BROWSER_MODES; the wrapper ignores any other value and falls back to shared.
const MODES = ["shared", "auto-connect", "profile", "ephemeral"];

// shortcut: macOS and glibc Linux only (the packages pinned in package.json); musl/Windows need upstream's libc probe.
export function agentBrowserBin(agentDir: string): string {
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const pkg = `cli-${process.platform}-${arch}${process.platform === "linux" ? "-gnu" : ""}`;
  return join(agentDir, "git", "github.com", "tribble", "pawprint", "node_modules", "@agent-browser", pkg, "bin", "agent-browser");
}

// A recognized mode and an absolute binary override are kept; anything else (empty, whitespace,
// unknown mode, relative path) is replaced, so the wrapper never falls back to shared mode, PATH
// or a per-call relative lookup.
export function browserBinding(env: NodeJS.ProcessEnv, agentDir: string) {
  const fallback = agentBrowserBin(agentDir);
  const issues: string[] = [];
  let mode = "ephemeral";
  const wantMode = env.PI_AGENT_BROWSER_MODE;
  if (wantMode !== undefined) {
    if (MODES.includes(wantMode)) mode = wantMode;
    else issues.push(`PI_AGENT_BROWSER_MODE=${JSON.stringify(wantMode)} is not a browser mode (${MODES.join(", ")}); using ephemeral`);
  }
  let bin = fallback;
  const wantBin = env.PI_AGENT_BROWSER_BIN;
  if (wantBin !== undefined) {
    if (isAbsolute(wantBin.trim())) bin = wantBin.trim();
    else issues.push(`PI_AGENT_BROWSER_BIN=${JSON.stringify(wantBin)} is not an absolute path; using ${fallback}`);
  }
  return { mode, bin, fallback, issues };
}

// The one literal-argv format for printed commands, read identically by bash and fish: plain words stay
// bare; otherwise single-quoted runs, with ' and \ written as \' and \\ outside the quotes (fish reads
// both escapes inside single quotes). Control characters have no shared literal form: no command then.
export function shellArgs(argv: string[]): string | undefined {
  if (argv.some((a) => /[\x00-\x1f\x7f]/.test(a))) return undefined;
  return argv.map((a) => (/^[\w@+=:,./-]+$/.test(a) ? a : a.split(/(['\\])/).map((p) => (p === "'" || p === "\\" ? `\\${p}` : p && `'${p}'`)).join("") || "''")).join(" ");
}

// Pi's same-commit repair only checks `dependencies`, so a skipped optional platform package comes back
// only with a fresh clone. Scoped to this agent dir, then `then` (setup's own re-run) if given.
export function reinstallCommand(agentDir: string, then: string[] = []): string | undefined {
  const pi = shellArgs(["env", `PI_CODING_AGENT_DIR=${agentDir}`, "pi"]);
  const next = shellArgs(then);
  if (pi === undefined || next === undefined) return undefined;
  return `${pi} remove git:github.com/tribble/pawprint && ${pi} install git:github.com/tribble/pawprint${next ? ` && ${next}` : ""}`;
}

export function missingCliHelp(bin: string, agentDir: string): string {
  const cmd = reinstallCommand(agentDir);
  const how = cmd === undefined ? "its path has a control character, so run `pi remove git:github.com/tribble/pawprint`, then `pi install git:github.com/tribble/pawprint`, with PI_CODING_AGENT_DIR set to that dir" : cmd;
  return `agent-browser CLI missing at ${bin}. Reinstall pawprint for this agent dir: ${how} — this deletes and re-clones that agent dir's pawprint clone (with any local changes in it) and its settings entry; restart Pi afterwards. If npm skipped the CLI again, first clear the npm optional=false, omit=optional or dry-run setting, or the registry fault, shown in the install output. A global npm install does not reach it.`;
}

// pi-agent-browser-native v0.9.57 guidance.ts describes shared mode: persistent shared auth and
// /browser-auth sign-in. In ephemeral mode those lines are replaced (idempotently, every run).
const SHARED_RULE = /persistent auth|\/browser-auth/;
export const EPHEMERAL_RULES = [
  "agent_browser runs in ephemeral mode here: by default each root Pi session gets its own browser with no saved logins, shared only with subagents that declare this root; `close` discards its cookies and storage. The tool description's persistent shared-auth default does not apply. Use `sessionMode: \"fresh\"` for an extra clean session. A deliberate `--profile`, `--auto-connect`/`--cdp` or `--state`/`--restore` call leaves that isolation.",
  "If a site needs interactive login or MFA, sign in inside this root's agent_browser browser: run `close`, then `--headed open <url>`, ask the user to sign in in that window, then continue there. `/browser-auth` and `pi-agent-browser auth` sign in a separate shared browser that this session does not use.",
];

export function ephemeralBrowserGuidance(o: { toolSnippets: Record<string, string>; toolGuidelines: Record<string, string[]> }) {
  const rules = o.toolGuidelines.agent_browser;
  if (rules === undefined) return;
  o.toolGuidelines.agent_browser = [...rules.filter((r) => !SHARED_RULE.test(r) && !EPHEMERAL_RULES.includes(r)), ...EPHEMERAL_RULES];
  const snippet = o.toolSnippets.agent_browser;
  if (snippet !== undefined) o.toolSnippets.agent_browser = snippet.replace("persistent shared auth by default", "ephemeral per-root browser");
}

// The wrapper's missing-binary error (process.ts) advises a global install, which never reaches the bound path.
export function privateCliRepair<T extends { type: string; text?: string }>(content: T[], bin: string, repair: string): T[] {
  const upstream = `Could not find "${bin}" on PATH. Install it with: npm install -g agent-browser`;
  if (!content.some((c) => c.text?.includes(upstream))) return content;
  return content.map((c) => (c.text?.includes(upstream) ? { ...c, text: c.text.split(upstream).join(repair) } : c));
}

export default function agentBrowserCli(pi: ExtensionAPI) {
  // This file is <agent-dir>/extensions/agent-browser-cli.ts once applied.
  const agentDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const { mode, bin, fallback, issues } = browserBinding(process.env, agentDir);
  process.env.PI_AGENT_BROWSER_MODE = mode;
  process.env.PI_AGENT_BROWSER_BIN = bin;
  // An explicit override is the operator's path: point back at it, not at pawprint's reinstall.
  const help = bin === fallback ? missingCliHelp(bin, agentDir) : `agent-browser CLI missing at ${bin}, set by PI_AGENT_BROWSER_BIN. Fix that path, or unset PI_AGENT_BROWSER_BIN to use pawprint's pinned CLI.`;
  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) return;
    for (const issue of issues) ctx.ui.notify(`agent-browser: ${issue}`, "warning");
    if (!existsSync(bin)) ctx.ui.notify(help, "warning");
  });
  pi.on("before_agent_start", (event) => {
    if (process.env.PI_AGENT_BROWSER_MODE === "ephemeral") ephemeralBrowserGuidance(event.systemPromptOptions);
  });
  pi.on("tool_result", (event) => {
    if (event.toolName !== "agent_browser" || process.env.PI_AGENT_BROWSER_BIN !== bin) return;
    const content = privateCliRepair(event.content, bin, help);
    return content === event.content ? undefined : { content };
  });
}

// setup.sh: `<agent-dir>` prints the bound path; `--reinstall <agent-dir> <setup argv...>` prints the scoped
// reinstall followed by that argv, or exits 1 when it has no literal form.
if (import.meta.main) {
  const [arg, ...rest] = process.argv.slice(2);
  const out = arg === "--reinstall" ? reinstallCommand(rest[0] ?? "", rest.slice(1)) : agentBrowserBin(arg ?? "");
  if (out === undefined) process.exit(1);
  console.log(out);
}
