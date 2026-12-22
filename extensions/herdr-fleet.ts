// herdr-fleet.ts — native fleet UX on the host that launched this Pi: the Herdr TUI or a herdr-core (hc) terminal.
//   /fleet                  compact status surface: named agents + live state + owner [mine]/[yours] (zero-token)
//   /delegate <name> <task> spawn a named pi in a new tab (Delivery Lead: native worktree workspace; otherwise THIS workspace) or, on hc, a child terminal; requires `Owner outcome:`; --external-only for an ordinary-directory writer and its review
//   /ws [repo|dir] <purpose> new focused workspace (Herdr TUI only): dir from identifier or the model's read of the purpose; name from purpose; repo ids from `configs/ws.json`
// Delegated pane agents are first-class: they join intercom under their herdr name,
// and you talk to them by focusing their pane (herdr agent focus <name>).
import { getAgentDir, hasTrustRequiringProjectResources, ProjectTrustStore, SettingsManager, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { normalizeContext, StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, realpathSync } from "node:fs";
import { resolve, join, isAbsolute, basename, dirname, sep } from "node:path";
import { claimWriter, createWorktree, gitOutput, readWriterClaim, removeWriterClaim, withWriterOperation, worktreeDestination, worktreeIdentity, writerClaimPath, type Worktree, type WriterClaim } from "./lib/worktree.ts";

// One host per run: the one that launched this Pi. Both tuples are ambiguous, and neither host is queried to choose.
type HostKind = "herdr" | "hc";
function hostKind(): HostKind {
  const herdrEnv = process.env.HERDR_ENV === "1";
  const hcEnv = !!process.env.HC_TERMINAL_ID;
  if (herdrEnv && hcEnv) throw new Error("Both Herdr (HERDR_ENV=1) and herdr-core (HC_TERMINAL_ID) are set; refusing to choose a host. Start this Pi from one host only, and start the hc core without HERDR_* in its environment");
  if (hcEnv) return "hc";
  if (!herdrEnv) throw new Error("not running inside Herdr (HERDR_ENV is not 1) or a herdr-core terminal (HC_TERMINAL_ID is unset)");
  return "herdr";
}

// The herdr skill forbids inspect/control from outside Herdr; every command's execs route through herdr().
function assertHerdr() {
  if (hostKind() !== "herdr") throw new Error("This Herdr TUI command is unavailable in a herdr-core terminal");
}

function isHeadlessChild() {
  return process.env.PAWPRINT_FLEET_LEAF === "1" ||
    process.env.PI_SUBAGENT_CHILD === "1" ||
    process.env.PI_INTERCOM_ROOT_SESSION_ID !== undefined ||
    process.env.PI_INTERCOM_PARENT_SESSION_ID !== undefined;
}

function assertPaneLaunch() {
  hostKind();
  if (isHeadlessChild()) throw new Error("leaf sessions/subagents cannot launch pane agents");
}

async function herdr(pi: ExtensionAPI, args: string[], signal?: AbortSignal): Promise<unknown> {
  assertHerdr();
  signal?.throwIfAborted();
  const r = await pi.exec("herdr", args, { signal });
  if (r.code !== 0) {
    throw new Error(`herdr ${args.join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
  }
  return (JSON.parse(r.stdout) as { result: unknown }).result;
}

async function hc(pi: ExtensionAPI, args: string[], signal?: AbortSignal): Promise<unknown> {
  if (hostKind() !== "hc") throw new Error("herdr-core commands are unavailable outside a herdr-core terminal");
  signal?.throwIfAborted();
  const r = await pi.exec("hc", args, { signal });
  if (r.code !== 0) throw new Error(`hc ${args.slice(0, 2).join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
  return JSON.parse(r.stdout);
}

interface HcTerminal {
  address?: string; name?: string; cwd?: string; state?: string; parent?: string | null; pid?: number;
  status?: { state?: string } | null; foreground?: { pid?: number; cwd?: string; name?: string; argv?: string[] } | null;
}
const hcTerminal = async (pi: ExtensionAPI, address: string, signal?: AbortSignal) => await hc(pi, ["get", address, "--json"], signal) as HcTerminal;
async function hcCore(pi: ExtensionAPI, signal?: AbortSignal): Promise<string> {
  const status = await hc(pi, ["server", "status", "--json"], signal) as { core?: { id?: unknown } };
  const core = status.core?.id;
  if (typeof core !== "string" || !core) throw new Error("herdr-core identity is unavailable; inspect `hc server status`");
  return core;
}

// hc records no Pi session. Pi names its current session in its own process title, which hc reads live from the
// foreground process: no store to go stale, and a switch or exit replaces or removes it.
const sessionTitle = (id: string, file?: string) => `pi session=${id}${file ? ` file=${file}` : ""}`;
function reportSessionTitle(ctx: ExtensionContext) {
  if (!process.env.HC_TERMINAL_ID || process.env.HERDR_ENV === "1") return;
  const id = ctx.sessionManager.getSessionId();
  // libuv truncates titles to the original argv size; keep only a title that reads back exactly.
  for (const title of [sessionTitle(id, ctx.sessionManager.getSessionFile()), sessionTitle(id), "pi"]) {
    process.title = title;
    if (process.title === title) return;
  }
}
function titleSession(argv0: unknown): FleetAgent["agent_session"] {
  const match = typeof argv0 === "string" ? /^pi session=([0-9a-f-]{36})(?: file=(\/.+))?$/.exec(argv0) : null;
  if (!match) return undefined;
  return match[2] && basename(match[2]).endsWith(`_${match[1]}.jsonl`) ? { kind: "path", value: match[2] } : { kind: "id", value: match[1] };
}

type Host = { kind: "herdr"; self?: string } | { kind: "hc"; self: string; core: string; foreground: number; session: FleetAgent["agent_session"] };

// This Pi is the foreground process, or the only child its shell started in the shell's own foreground group: hc's `+`
// runs `fish -c 'command pi; exec fish -li'`, so fish stays the foreground. Bash-tool commands run detached in their own group.
async function boundToForeground(pi: ExtensionAPI, terminal: string, foreground: number, signal?: AbortSignal): Promise<boolean> {
  if (foreground === process.pid) return true;
  signal?.throwIfAborted();
  const r = await pi.exec("ps", ["-A", "-o", "pid=,ppid=,pgid=,tpgid="], { signal });
  const unproven = `herdr-core terminal ${terminal}'s binding to this Pi is unknown`;
  if (r.code !== 0) throw new Error(`${unproven}: the process table is unavailable: ${(r.stderr || r.stdout).trim()}`);
  const rows = r.stdout.trim().split("\n").map((line) => line.trim().split(/\s+/).map((field) => /^-?\d+$/.test(field) ? Number(field) : NaN));
  if (rows.some((row) => row.length !== 4 || !row.every(Number.isSafeInteger))) throw new Error(`${unproven}: the process table is malformed`);
  const own = rows.filter(([pid]) => pid === process.pid);
  if (own.length !== 1) throw new Error(`${unproven}: the process table has no row for this Pi ${process.pid}`);
  if (own[0].slice(1).some((id) => id !== foreground)) return false;
  const group = rows.filter(([, ppid, pgid]) => ppid === foreground && pgid === foreground);
  if (group.length !== 1) throw new Error(`${unproven}: it is ambiguous, ${group.length} children of foreground process ${foreground} share its group (${group.map(([pid]) => pid).join(", ")})`);
  return true;
}

// Herdr keeps its existing pane checks. On hc, this Pi must be bound to its terminal's live foreground process.
async function resolveHost(pi: ExtensionAPI, ctx: ExtensionContext, signal?: AbortSignal): Promise<Host> {
  if (hostKind() === "herdr") return { kind: "herdr", self: process.env.HERDR_PANE_ID };
  const self = process.env.HC_TERMINAL_ID ?? "";
  const core = await hcCore(pi, signal);
  const terminal = await hcTerminal(pi, self, signal);
  const foreground = terminal.foreground?.pid;
  if (terminal.state !== "live" || typeof foreground !== "number" || !Number.isSafeInteger(foreground) || foreground <= 1 || !await boundToForeground(pi, self, foreground, signal)) {
    throw new Error(`herdr-core terminal ${self} is not bound to this Pi process (foreground pid ${foreground ?? "unknown"}, this Pi ${process.pid}). Run Pi in its own hc terminal, directly or as the only program its shell runs in the foreground`);
  }
  const file = nativeOwnerFile(ctx);
  return { kind: "hc", self, core, foreground, session: file ? { kind: "path", value: file } : { kind: "id", value: ctx.sessionManager.getSessionId() } };
}

// A plain shell is hidden from /fleet only: it may be running a script, so it still occupies its directory.
const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh", "nu"]);

function hcAgent(terminal: HcTerminal, host: Extract<Host, { kind: "hc" }>): FleetAgent {
  const fg = terminal.foreground;
  const live = terminal.state === "live" && typeof fg?.pid === "number";
  const self = terminal.address === host.self;
  const agent_session = !live ? undefined : self ? (fg.pid === host.foreground ? host.session : undefined) : titleSession(fg.argv?.[0]);
  const shell = !terminal.status && !agent_session && fg?.pid !== undefined && fg.pid === terminal.pid && SHELLS.has(fg.name ?? "");
  return { name: terminal.name, pane_id: terminal.address, parent: terminal.parent ?? undefined, agent_status: terminal.status?.state ?? undefined,
    pid: fg?.pid, rootPid: terminal.pid, state: terminal.state, self, agent_session, shell, cwd: terminal.cwd, foreground_cwd: fg?.cwd };
}

const canonical = (path: string | undefined) => {
  try { return path ? realpathSync.native(path) : undefined; } catch { return undefined; }
};

// The launched program itself: this caller's live child on the recorded core, at the recorded cwd, titled with the recorded session.
function hcChildMismatch(agent: FleetAgent, host: Extract<Host, { kind: "hc" }>, record: LaunchRecord): string | undefined {
  if (agent.state !== "live" || agent.parent !== host.self) return `terminal ${agent.pane_id} is ${agent.state ?? "unknown"} or not this caller's child`;
  if (record.hcCore !== host.core) return `terminal ${agent.pane_id} was launched on core ${record.hcCore ?? "unknown"}, not ${host.core}`;
  if (canonical(agent.cwd) !== record.cwd || canonical(agent.foreground_cwd) !== record.cwd) return `terminal ${agent.pane_id} is not running in ${record.cwd}`;
  if (agent.agent_session && (agent.pid !== agent.rootPid || (record.childPid !== undefined && agent.pid !== record.childPid))) {
    return `the titled process in terminal ${agent.pane_id} is not the process this launch started`;
  }
  return undefined;
}
function verifyHcChild(agent: FleetAgent, host: Extract<Host, { kind: "hc" }>, record: LaunchRecord) {
  const mismatch = hcChildMismatch(agent, host, record);
  if (mismatch) throw new Error(mismatch);
  verifySessionHeader(agent.agent_session, record);
}
// One readiness budget covers the child's title, its Intercom join and the final identity check before the task is sent.
const HC_READY_MS = 60_000;
const NOT_SENT_LATE = "the 60 s readiness limit passed. No task was sent";
// What must still hold for the send: the deadline, no cancellation and the Intercom pool the child was launched into.
interface Ready { deadline: number; signal?: AbortSignal; pool: string | undefined }
// A read races the deadline and cancellation, so a stalled or late read cannot lead to a send.
async function bounded<T>(read: Promise<T>, ready: Ready, what: string): Promise<T> {
  const { deadline, signal } = ready;
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const value = await Promise.race([read, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${what}: ${NOT_SENT_LATE}`)), Math.max(0, deadline - Date.now()));
      onAbort = () => reject(new Error(`${what}: cancelled. No task was sent`));
      if (signal?.aborted) onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
    })]);
    readyOrThrow(ready, what);
    return value;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}
function readyOrThrow(ready: Ready, what: string) {
  if (ready.signal?.aborted) throw new Error(`${what}: cancelled. No task was sent`);
  if (Date.now() > ready.deadline) throw new Error(`${what}: ${NOT_SENT_LATE}`);
  samePool(ready.pool);
}
const pause = (ready: Ready, what: string) =>
  bounded(new Promise((resolve) => setTimeout(resolve, Math.min(250, Math.max(0, ready.deadline - Date.now())))), ready, what);

// Fresh reads: the active core, then the terminal.
async function verifyHcChildNow(pi: ExtensionAPI, host: Extract<Host, { kind: "hc" }>, address: string, record: LaunchRecord, ready: Ready) {
  const what = `Identity check of terminal ${address}`;
  if (await bounded(hcCore(pi, ready.signal), ready, what) !== host.core) throw new Error(`herdr-core identity changed from ${host.core}; inspect \`hc server status\`. No task was sent`);
  const agent = hcAgent(await bounded(hcTerminal(pi, address, ready.signal), ready, what), host);
  verifyHcChild(agent, host, record);
  return agent;
}

// hc cannot wait for a process title: poll its live read within the readiness budget.
async function hcReady(pi: ExtensionAPI, host: Extract<Host, { kind: "hc" }>, address: string, record: LaunchRecord, ready: Ready): Promise<number | undefined> {
  const what = `Waiting for Pi in terminal ${address} to report session ${record.childSessionId}`;
  for (;;) {
    const agent = hcAgent(await bounded(hcTerminal(pi, address, ready.signal), ready, what), host);
    if (agent.agent_session || agent.state !== "live") {
      verifyHcChild(agent, host, record);
      return agent.pid;
    }
    if (agent.agent_status === "blocked") throw new Error(`Pi in terminal ${address} is blocked before reporting its session (trust or another dialog). No task was sent`);
    await pause(ready, what);
  }
}

// hc has no session-addressed input, so hc tasks travel through standalone Intercom: wait for the child's UUID in its
// roster, then send once through its supported extension outbox with Intercom's normal delivery semantics.
interface IntercomChannel { snapshot(): { connected: boolean }; listSessions(): Promise<{ id: string }[]> }
interface OutboxResult { requestId?: string; status?: string; code?: string; detail?: string; messageId?: string }
const intercoms = new WeakMap<ExtensionAPI, { channel?: IntercomChannel; results: Map<string, (result: OutboxResult) => void> }>();
const OUTBOX_RESULT_MS = 60_000;
// Outbox codes settled before any message leaves this Pi.
const NOT_SENT = new Set(["invalid_request", "duplicate_request", "target_not_found", "target_ambiguous", "self_target", "user_cancelled", "confirmation_unavailable"]);

function intercomChannel(pi: ExtensionAPI) {
  const intercom = intercoms.get(pi);
  const channel = intercom?.channel;
  if (!intercom || !channel) throw new Error("Intercom is not loaded in this Pi; on herdr-core the task travels only through standalone pi-intercom. No task was sent");
  if (!channel.snapshot().connected) throw new Error("Intercom is not connected to its broker; inspect `intercom status`. No task was sent");
  return { intercom, channel };
}

async function intercomJoined(pi: ExtensionAPI, to: string, ready: Ready) {
  const { channel } = intercomChannel(pi);
  const what = `Waiting for session ${to} to join Intercom`;
  while (!(await bounded(channel.listSessions(), ready, what)).some((session) => session.id === to)) await pause(ready, what);
}

// Sends once. Call it with no await between the final identity check and this call.
async function intercomSend(pi: ExtensionAPI, to: string, message: string, ready: Ready): Promise<string | undefined> {
  const { intercom } = intercomChannel(pi);
  const { signal } = ready;
  readyOrThrow(ready, `Task for session ${to}`);
  const requestId = randomUUID();
  const unknown = `The task may have reached session ${to}; inspect it before any resend`;
  let onAbort: (() => void) | undefined;
  const result = await new Promise<OutboxResult | string>((resolve) => {
    const timer = setTimeout(() => resolve(`Intercom returned no outbox result within 60 s. ${unknown}`), OUTBOX_RESULT_MS);
    onAbort = () => { clearTimeout(timer); resolve(`Cancelled after the task was handed to the Intercom outbox (request ${requestId}). ${unknown}`); };
    intercom.results.set(requestId, (value) => { clearTimeout(timer); resolve(value); });
    pi.events.emit("intercom:outbox-request", { version: 1, requestId, extensionId: "pawprint-fleet", extensionName: "pawprint herdr-fleet", to, message });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  }).finally(() => {
    intercom.results.delete(requestId);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  });
  if (typeof result === "string") throw new Error(result);
  if (result.status === "sent") return result.messageId;
  const reported = `${result.status ?? "unknown"} ${result.code ?? "unknown"}: ${result.detail ?? "no detail"}`;
  if (NOT_SENT.has(result.code ?? "")) throw new Error(`Intercom did not send the task: ${reported}`);
  throw new Error(`Intercom reported ${reported}. The task may have reached session ${to}; inspect it before any resend`);
}

// An absolute program is never a template name. Children never inherit the other host's metadata or another
// Intercom pool from the core; the caller's current pool is set explicitly below.
const HC_ENV = ["/usr/bin/env", ...["HERDR_ENV", "HERDR_PANE_ID", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID", "HERDR_SOCKET_PATH", "HERDR_BIN_PATH", "PI_INTERCOM_SCOPE_ID"].flatMap((name) => ["-u", name])];
// The caller's current Intercom pool, as pi-intercom reads it (trimmed; empty is the default pool). /intercom-pool updates it live.
const currentPool = () => process.env.PI_INTERCOM_SCOPE_ID?.trim() || undefined;
function launchPool(): string | undefined {
  const pool = currentPool();
  if (pool && hasControls(pool)) throw new Error("This Pi's Intercom pool name has control characters and cannot be passed to a herdr-core child. Switch pools with /intercom-pool first. No Git, terminal or claim was created");
  return pool;
}
// A child runs in the pool captured at launch; after a switch its parent could no longer reach it.
function samePool(pool: string | undefined) {
  const now = currentPool();
  if (now !== pool) throw new Error(`This Pi switched Intercom pool from ${pool ?? "default"} to ${now ?? "default"} during the launch. A child launched here belongs to pool ${pool ?? "default"}. No task was sent`);
}

const inspectCommands = (kind: HostKind, id: string) => kind === "hc"
  ? `\`hc get ${id}\` and \`hc read ${id} --lines 120\``
  : `\`herdr agent get ${id}\` and \`herdr agent read ${id} --source recent-unwrapped --lines 120\``;

function findPaneId(x: unknown): string | null {
  if (!x || typeof x !== "object") return null;
  const o = x as Record<string, unknown>;
  if (typeof o.pane_id === "string") return o.pane_id;
  for (const v of Object.values(o)) {
    const hit = findPaneId(v);
    if (hit) return hit;
  }
  return null;
}

// Explicit repo map, never scanned: ~/.pi/agent/configs/ws.json → {"repos": {"workos": "~/work/workos", ...}}
const wsConfigPath = () => `${process.env.HOME}/.pi/agent/configs/ws.json`;
function repoMap(): Record<string, string> {
  if (!existsSync(wsConfigPath())) return {};
  const raw = (JSON.parse(readFileSync(wsConfigPath(), "utf8")) as { repos?: Record<string, string> }).repos ?? {};
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v.replace(/^~(?=$|\/)/, process.env.HOME ?? "~")]));
}

const PLAN_RULE = (repos: string[]) =>
  `You plan a coding-agent workspace. Reply with JSON only: {"name": string, "repo": string|null}.
name: 2-4 short lowercase terms joined by hyphens describing the durable purpose of the work (e.g. fix-auth-refresh, ci-test-selection). Never a repository name.
repo: which of these repositories the work belongs to, or null if you cannot tell: ${repos.join(", ")}.`;

interface WsPlan { name: string; dir: string }

// herdr --skill: agent names must match [a-z][a-z0-9_-]{0,31} and be unique among live agents.
const LEGAL_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

// Directory from an explicit identifier (path or configured repo id as first word) or, failing that,
// the session model's read of the purpose. Name is model-derived either way unless already a slug.
async function planWorkspace(pi: ExtensionAPI, ctx: ExtensionCommandContext, args: string): Promise<WsPlan> {
  const [first = "", ...restWords] = args.split(/\s+/).filter(Boolean);
  let dir: string | undefined;
  let hint = args;
  const expanded = first.replace(/^~(?=$|\/)/, process.env.HOME ?? "~");
  const repos = repoMap();
  if (first && repos[first]) dir = isAbsolute(repos[first]) ? repos[first] : resolve(executionCwd(pi, ctx), repos[first]);
  else if (first) {
    let explicit: string | undefined;
    if (isAbsolute(expanded)) explicit = expanded;
    else {
      try {
        explicit = resolve(executionCwd(pi, ctx), expanded);
      } catch {
        // This speculative directory probe may fall back to model-selected repo prose.
      }
    }
    if (explicit && existsSync(explicit) && statSync(explicit).isDirectory()) dir = realpathSync.native(explicit);
  }
  if (dir) hint = restWords.join(" ");
  if (dir && LEGAL_NAME.test(hint)) return { name: hint, dir }; // slug + dir: no model call
  // A single-token hint beside an explicit dir/repo is a requested name, not a purpose: never
  // silently replace an illegal one with a model-invented one. Multi-word hints stay purposes.
  if (dir && hint && !hint.includes(" ")) {
    throw new Error(`illegal agent name "${hint}" — must match [a-z][a-z0-9_-]{0,31} (start with a letter, ≤32 chars); give a multi-word purpose to have the model choose`);
  }

  let source = hint;
  if (!source) {
    const users = ctx.sessionManager
      .getBranch()
      .flatMap((e) => {
        if (e.type !== "message" || e.message.role !== "user") return [];
        const c = e.message.content;
        return [typeof c === "string" ? c : c.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n")];
      })
      .slice(-3);
    source = users.join("\n---\n").slice(-4000);
  }
  if (!source.trim()) throw new Error("nothing to plan from — /ws [repo|dir] <purpose>");
  const repoIds = Object.keys(repos);
  if (!dir && repoIds.length === 0) throw new Error(`no repos configured — add {"repos": {"<id>": "<path>"}} to ${wsConfigPath()} or /ws <dir> <purpose>`);
  const model = ctx.model;
  if (!model) throw new Error("no model selected");
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok) throw new Error(auth.error);
  const provider = ctx.modelRegistry.getProvider(model.provider);
  if (!provider) throw new Error(`no provider ${model.provider}`);
  // normalizeContext folds the planning persona into a leading system message — a raw
  // { systemPrompt } field is not a TranscriptContext and the provider drops it silently.
  // stream, not streamSimple: its reasoning option would newly enable thinking here.
  const r = await provider
    .stream(
      model,
      normalizeContext({ systemPrompt: PLAN_RULE(repoIds), messages: [{ role: "user", content: [{ type: "text", text: source }], timestamp: Date.now() }] }),
      { apiKey: auth.apiKey, headers: auth.headers, env: auth.env }
    )
    .result();
  if (r.stopReason === "error") throw new Error(r.errorMessage ?? "planning call failed");
  const text = r.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
  const json = text.match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error(`model returned no plan: ${JSON.stringify(text)}`);
  const plan = JSON.parse(json) as { name?: string; repo?: string | null };
  const name = String(plan.name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/^[^a-z]+/, "") // herdr names start with a letter
    .slice(0, 32);
  if (!name) throw new Error(`model returned no usable name: ${json}`);
  if (!dir) {
    if (!plan.repo || !repos[plan.repo]) throw new Error(`can't tell which repo — /ws <repo> ${hint}`);
    dir = repos[plan.repo];
  }
  return { name, dir };
}

const ICON: Record<string, string> = { working: "⚙", idle: "○", done: "✓" };
const RANK: Record<string, number> = { working: 0, idle: 1, done: 2 };

interface FleetAgent {
  name?: string;
  cwd?: string;
  pane_id?: string;
  focused?: boolean;
  agent_status?: string;
  workspace_id?: string;
  foreground_cwd?: string;
  agent_session?: { kind: string; value: string };
  self?: boolean;
  // hc only: a plain shell, hidden from /fleet but still an occupant.
  shell?: boolean;
  // hc only: caller terminal, foreground and root program pids, and lifecycle state.
  parent?: string;
  pid?: number;
  rootPid?: number;
  state?: string;
}

async function agentList(pi: ExtensionAPI, host: Host, signal?: AbortSignal): Promise<FleetAgent[]> {
  if (host.kind === "hc") {
    const list = await hc(pi, ["ls", "--json"], signal) as { terminals?: { address?: unknown }[] };
    if (!Array.isArray(list.terminals)) throw new Error("herdr-core terminal list is unavailable; state is unknown");
    const agents = await Promise.all(list.terminals.map(async (t) => hcAgent(await hcTerminal(pi, String(t.address), signal), host)));
    // resolveHost's proof may be stale: re-prove the binding on this inventory before its row gets a session or skips occupancy.
    const self = agents.filter((agent) => agent.self);
    if (self.length !== 1 || self[0].state !== "live" || self[0].pid !== host.foreground || !await boundToForeground(pi, host.self, host.foreground, signal)) {
      throw new Error(`herdr-core terminal ${host.self} is no longer bound to this Pi process (foreground pid ${self.length === 1 ? self[0].pid ?? "unknown" : `${self.length} rows`}, bound ${host.foreground}); state is unknown`);
    }
    return agents;
  }
  const result = await herdr(pi, ["agent", "list"], signal) as { agents?: FleetAgent[] };
  if (!Array.isArray(result.agents)) throw new Error("Native agent list is unavailable; state is unknown");
  return result.agents.map((agent) => ({ ...agent, self: agent.pane_id !== undefined && agent.pane_id === host.self }));
}

// Workspace membership selects launch topology, never ownership.
function myWorkspace(agents: FleetAgent[]): string | undefined {
  return agents.find((a) => a.self)?.workspace_id;
}

// herdr agent names are unique per server and double as intercom addresses: suffix on collision,
// truncating the base so the suffixed name still fits the 32-char limit.
function uniqueName(name: string, agents: FleetAgent[], role?: Role): string {
  const taken = new Set(agents.map((a) => a.name));
  const purpose = role === "coordinator"
    ? name.replace(/(^|[-_])coordinator(?=$|[-_])/g, "").replace(/^[-_]+|[-_]+$/g, "")
    : name;
  // A legal incoming coordinator-3d-print must not become an illegal digit-led name.
  const leadingRole = role === "coordinator" && purpose && !/^[a-z]/.test(purpose) ? "coordinator-" : "";
  const suffix = role === "coordinator" && !leadingRole ? (purpose ? "-coordinator" : "coordinator") : "";
  for (let i = 1; ; i++) {
    const collision = i === 1 ? "" : `-${i}`;
    const prefix = purpose.slice(0, 32 - leadingRole.length - suffix.length - collision.length);
    const label = `${leadingRole}${role === "coordinator" ? prefix.replace(/[-_]+$/, "") : prefix}${suffix}${collision}`;
    if (!taken.has(label)) return label;
  }
}

// The name herdr is asked to create: collision-suffixed, then re-validated at the creation
// boundary — an illegal name must never reach tab/workspace create whatever the upstream path.
function finalName(base: string, agents: FleetAgent[], role?: Role): string {
  const name = uniqueName(base, agents, role);
  if (!LEGAL_NAME.test(name)) throw new Error(`illegal agent name "${name}" — must match [a-z][a-z0-9_-]{0,31}`);
  return name;
}

// A failed agent start/prompt can leave a live child (agent_not_ready keeps the name; a stalled
// prompt may still have been delivered). A listed name can be claimed by someone else before our
// start, so inspection targets the returned pane ID, not the name. No auto-retry, no closing.
async function agentOp(pi: ExtensionAPI, args: string[], name: string, paneId: string, signal?: AbortSignal): Promise<unknown> {
  try {
    return await herdr(pi, args, signal);
  } catch (e) {
    throw new Error(
      `${e instanceof Error ? e.message : String(e)} — ${name} (pane ${paneId}) may be live: ` +
        `inspect with ${inspectCommands("herdr", paneId)}; ` +
        "a timeout or stall is not proof of non-delivery — do not resubmit blindly"
    );
  }
}

// Every delegated task must carry the owner's verbatim ask so intent survives every hop
// (coordinator → implementer → reviewer). Paraphrased design briefs are how a one-line fix
// became a 1,200-line rewrite (staging-deploy-triage post-mortem, 2026-09-14).
const OWNER_OUTCOME = /^Owner outcome:/m;

// Appended to every delegated task: the child's contract with its spawner (addressed by intercom ID).
const CONTRACT = (me: string, name: string, role: Role, kind: HostKind) =>
  `You were spawned by intercom session \`${me}\`. The \`Owner outcome:\` block above is the user's verbatim ask and the only authority on intent; everything else in this brief is your spawner's derived design and may be wrong — if the two conflict, follow the owner outcome and tell \`${me}\`. Copy the \`Owner outcome:\` block unchanged into every subagent brief you write (reviewer included). When done, report ONCE to intercom session \`${me}\` (that is your spawner's ID; use it verbatim) as one line: ✅ ${name} — <outcome>. ${role === "delivery-lead" || isLeafRole(role) || kind === "hc" ? "Return owned native session/pane/command identities, exit evidence and unresolved decisions. Remain idle and available in this session for follow-up and corrections; the launching parent owns native closure and cleanup. Never treat a completed result as proof that command descendants exited." : 'Then close your own tab: `herdr tab close "$HERDR_TAB_ID"`.'}`;

const MAIN_ROLES = ["coordinator", "coder", "delivery-lead"] as const;
const LEAF_ROLES = ["worker", "fixer", "reviewer", "reviewer-security", "writer", "scout", "context-builder", "oracle", "debugger"] as const;
const ROLES = [...MAIN_ROLES, ...LEAF_ROLES] as const;
type Role = typeof ROLES[number];
// Briefs and launch records from before the rename say managed-coder: the same bounded Delivery Lead.
const INPUT_ROLES = [...ROLES, "managed-coder"] as const;
const canonicalRole = (role: string) => role === "managed-coder" ? "delivery-lead" : role;
const isRole = (role: string): role is Role => (ROLES as readonly string[]).includes(role);
const isLeafRole = (role: string) => (LEAF_ROLES as readonly string[]).includes(role);
const isCodeLeaf = (role: Role) => ["worker", "reviewer", "reviewer-security"].includes(role);
const isReviewRole = (role: string) => role === "reviewer" || role === "reviewer-security";
const AUTHOR_ROLES = ["worker", "fixer", "writer"];
// Native turn states. Necessary before review, never proof that the author's commands exited.
const SETTLED_STATUSES = ["idle", "done"];
const EXTERNAL_ONLY = "External-only: change only the assigned external records and local evidence in this directory. Never edit, stage or commit a repository; repository edits need a writer in a linked task worktree.";
const EXTERNAL_REVIEW = "External-only review: review the external-only writer's fixed candidate and local evidence in this directory. Do not edit files or repositories and do not change external records.";
type Mode = "interactive" | "delegated";
interface RoleProfile { model: string; thinking: string; instructionsFile: string; contract?: string }
const REVIEW_FAMILIES = ["openai", "anthropic"] as const;
interface LaunchRequest { name: string; task: string; role?: typeof INPUT_ROLES[number]; reviewFamily?: string; mode?: "delegated"; cwd?: string; base?: string; noProjectResources?: boolean; externalOnly?: boolean }

interface LaunchRecord {
  ownerSessionId: string;
  ownerSessionFile?: string;
  childSessionId: string;
  launchId: string;
  name: string;
  role: string;
  phase: string;
  sourceCwd: string;
  cwd: string;
  branch?: string | null;
  base?: string;
  baseCommit?: string;
  worktreeKey?: string;
  claimHash?: string;
  paneId?: string;
  externalOnly?: boolean;
  error?: string;
  // Absent on Herdr TUI records. On hc, paneId is a terminal address on core hcCore, run by childPid.
  host?: "hc";
  hcCore?: string;
  childPid?: number;
}

// Another host's or core's handles cannot be observed from here, so they count as live.
const foreign = (r: LaunchRecord, host: Host) => (r.host ?? "herdr") !== host.kind || (host.kind === "hc" && r.hcCore !== host.core);

function nativeOwnerFile(ctx: ExtensionContext): string | undefined {
  const path = ctx.sessionManager.getSessionFile();
  if (path === undefined) return undefined;
  if (!isAbsolute(path) || hasControls(path)) throw new Error("Native parent session-file path is invalid; use a persistent Pi session");
  const canonical = existsSync(path) ? realpathSync.native(path) : join(realpathSync.native(dirname(path)), basename(path));
  if (hasControls(canonical)) throw new Error("Native parent session-file path contains control characters");
  return canonical;
}

function recordedLaunches(ctx: ExtensionContext): LaunchRecord[] {
  const records = new Map<string, LaunchRecord>();
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type !== "custom" || entry.customType !== "fleet-launch" || !entry.data || typeof entry.data !== "object") continue;
    const record = entry.data as LaunchRecord;
    records.set(JSON.stringify([record.ownerSessionId, record.ownerSessionFile, record.launchId]), record);
  }
  return [...records.values()];
}

function ownLaunches(ctx: ExtensionContext): LaunchRecord[] {
  const ownerFile = nativeOwnerFile(ctx);
  if (!ownerFile) return [];
  return recordedLaunches(ctx).filter(record => record.ownerSessionId === ctx.sessionManager.getSessionId() &&
    record.ownerSessionFile === ownerFile && typeof record.launchId === "string");
}

// Human context from this session's own launch record. It is neither permission nor settlement proof.
function describeLaunch(ctx: ExtensionContext, launch: LaunchRecord): string {
  let at: string | undefined;
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type === "custom" && entry.customType === "fleet-launch" && (entry.data as LaunchRecord | undefined)?.launchId === launch.launchId) at = entry.timestamp;
  }
  return `${launch.name} (session ${launch.childSessionId}, pane ${launch.paneId ?? "unknown"}, last recorded ${launch.phase} at ${at ?? "unknown time"}, launch ${launch.launchId})`;
}

const previousOwnerNote = (owner?: string) => owner ? ` Previous Delivery Lead in this tree: ${owner}. Its command exits were not checked.` : "";
const retainedAuthorNote = (author?: string) => author ? ` Retained author here: ${author}. Keep it paused until review returns; its command exits were not checked.` : "";

// Can another agent write to this tree? Besides observed occupants, any of this caller's own launches there
// counts, whatever its role, until it was prompted and its pane and session are gone from the native roster.
// Launches without a recorded Git-dir key (helpers, Coordinators) count when their canonical cwd is inside the tree.
// An ordinary directory has no key: every launch counts by cwd there, so a vanished tree's author still blocks.
// A closed predecessor's detached commands are not visible here; the operator settles them manually.
// Only a verified retained author may stay beside a review launch.
function assertNoOtherWriter(ctx: ExtensionContext, host: Host, live: FleetAgent[], tree: { root: string; key?: string }, launchId: string, retained?: string) {
  const inTree = (r: LaunchRecord) => r.worktreeKey !== undefined && tree.key !== undefined ? r.worktreeKey === tree.key
    : typeof r.cwd === "string" && (r.cwd === tree.root || r.cwd.startsWith(tree.root + sep));
  const blocking = ownLaunches(ctx).find((r) => inTree(r) && r.launchId !== launchId && r.launchId !== retained && !["failed-before-pane", "released"].includes(r.phase) &&
    (r.phase !== "prompted" || !r.paneId || foreign(r, host) || live.some((a) => a.pane_id === r.paneId || sessionMatches(a.agent_session, r.childSessionId))));
  if (blocking) throw new Error(`Another agent may still write to this task tree: ${describeLaunch(ctx, blocking)} is live or uncertain. Inspect and settle it before launching another agent there`);
}

function sessionMatches(ref: FleetAgent["agent_session"], childId: string): boolean {
  return ref?.kind === "id" ? ref.value === childId
    : ref?.kind === "path" && isAbsolute(ref.value) && basename(ref.value).endsWith(`_${childId}.jsonl`);
}

function verifySessionHeader(ref: FleetAgent["agent_session"], record: Pick<LaunchRecord, "childSessionId" | "cwd">) {
  if (!sessionMatches(ref, record.childSessionId)) throw new Error("Native child session identity is missing or mismatched");
  if (ref?.kind !== "path" || !existsSync(ref.value)) return; // Native files are lazy until the first user message.
  const fd = openSync(ref.value, "r");
  const buffer = Buffer.alloc(8192);
  let header: unknown;
  try { header = JSON.parse(buffer.subarray(0, readSync(fd, buffer)).toString("utf8").split("\n")[0]); }
  finally { closeSync(fd); }
  if (!header || typeof header !== "object") throw new Error("Invalid native child session header");
  const data = header as Record<string, unknown>;
  if (data.type !== "session" || data.id !== record.childSessionId || typeof data.cwd !== "string" || realpathSync.native(data.cwd) !== record.cwd) {
    throw new Error("Native child session header does not match this launch");
  }
}

// Review may run beside this caller's one live author in scope when that author was prompted, is
// bound to its recorded pane, session and saved header, and its native turn is settled. Anything else stays an occupant.
function retainedAuthor(ctx: ExtensionContext, host: Host, live: FleetAgent[], inScope: (r: LaunchRecord) => boolean): LaunchRecord | undefined {
  const bound = (r: LaunchRecord) => foreign(r, host) ? [] : live.filter((a) => a.pane_id === r.paneId || sessionMatches(a.agent_session, r.childSessionId));
  const authors = ownLaunches(ctx).filter((r) => AUTHOR_ROLES.includes(r.role) && inScope(r) && bound(r).length);
  if (authors.length !== 1) return undefined;
  const [author] = authors;
  const [agent, ...extra] = bound(author);
  if (author.phase !== "prompted" || extra.length || agent.pane_id !== author.paneId || (host.kind === "hc" && (author.childPid === undefined || hcChildMismatch(agent, host, author) !== undefined)) ||
    !sessionMatches(agent.agent_session, author.childSessionId) || !SETTLED_STATUSES.includes(agent.agent_status ?? "")) return undefined;
  // A prompted author has written its session header; without it the identity is unknown.
  if (agent.agent_session?.kind !== "path" || !existsSync(agent.agent_session.value)) {
    throw new Error(`Retained author's native session file is missing; its identity is unknown: ${describeLaunch(ctx, author)}`);
  }
  verifySessionHeader(agent.agent_session, author);
  return author;
}

// Only Git's own "no repository" answer admits an external venue; anything else may be a repository.
async function assertOutsideGit(pi: ExtensionAPI, cwd: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const r = await pi.exec("git", ["-C", cwd, "rev-parse", "--is-inside-work-tree"], { signal });
  if (r.code === 0 || r.killed || !/^fatal: not a git repository \(or any of the parent directories\)/m.test(r.stderr)) {
    throw new Error(`External-only writers cannot use a Git repository or unverified directory: ${cwd}. Repository edits need a writer in a linked task worktree`);
  }
}

// Agents whose canonical cwd is inside an ordinary task directory. Vanished paths are not occupancy.
function directoryOccupants(agents: FleetAgent[], dir: string) {
  return agents.filter((agent) => !agent.self && [agent.cwd, agent.foreground_cwd].some((cwd) => {
    if (!cwd) return false;
    let path: string;
    try { path = realpathSync.native(cwd); } catch { return false; }
    return path === dir || path.startsWith(dir + sep);
  }));
}

// Any uncertain leaf launch blocks unless it is this caller's own and its recorded tree identity verifies
// as a different Git tree than the target. Unknown ownership or scope stays globally blocking.
async function assertNoUncertainLeaf(pi: ExtensionAPI, ctx: ExtensionContext, record: LaunchRecord, targetKey: string | undefined, signal?: AbortSignal) {
  for (const prior of recordedLaunches(ctx)) {
    if (!isLeafRole(prior.role) || ["prompted", "failed-before-pane"].includes(prior.phase)) continue;
    const owned = prior.ownerSessionId === record.ownerSessionId && prior.ownerSessionFile === record.ownerSessionFile &&
      typeof prior.launchId === "string" && !!prior.launchId;
    if (owned && prior.launchId === record.launchId) continue;
    let recordedTree: Worktree | undefined;
    if (owned && typeof prior.cwd === "string" && isAbsolute(prior.cwd) && !hasControls(prior.cwd) &&
      typeof prior.worktreeKey === "string" && isAbsolute(prior.worktreeKey) && !hasControls(prior.worktreeKey)) {
      try { recordedTree = await worktreeIdentity(pi, prior.cwd, signal); }
      catch { signal?.throwIfAborted(); } // Unresolved identity stays globally blocking.
    }
    if (!recordedTree || recordedTree.key !== prior.worktreeKey || recordedTree.key === targetKey) {
      throw new Error("An uncertain leaf launch requires inspection; no automatic replacement without verified independent tree identity");
    }
  }
}

async function sameTreeOccupants(pi: ExtensionAPI, agents: FleetAgent[], worktree: Worktree, signal?: AbortSignal) {
  const occupants: FleetAgent[] = [];
  for (const agent of agents) {
    if (agent.self) continue;
    for (const cwd of new Set([agent.cwd, agent.foreground_cwd])) {
      if (!cwd) continue;
      let key: string;
      try { key = realpathSync.native(await gitOutput(pi, cwd, ["rev-parse", "--absolute-git-dir"], signal)); }
      catch {
        signal?.throwIfAborted();
        continue; // Non-Git or vanished paths are not observed same-tree occupancy.
      }
      if (key === worktree.key) { occupants.push(agent); break; }
    }
  }
  return occupants;
}

// eslint-disable-next-line no-control-regex -- Mirrors herdr's control-character rejection at the argv boundary.
const hasControls = (value: string) => /[\u0000-\u001f\u007f-\u009f]/.test(value);

function roleProfile(role: Role, reviewFamily?: string): RoleProfile {
  if (reviewFamily !== undefined) {
    if (role !== "reviewer" && role !== "reviewer-security") throw new Error("reviewFamily is only valid for reviewer and reviewer-security");
    if (!(REVIEW_FAMILIES as readonly string[]).includes(reviewFamily)) throw new Error(`reviewFamily must be ${REVIEW_FAMILIES.join(" or ")}`);
  }
  const path = join(getAgentDir(), "configs/session-roles.json");
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  const profile = raw && typeof raw === "object" ? (raw as Record<string, unknown>)[role] : undefined;
  if (!profile || typeof profile !== "object") throw new Error(`missing ${role} profile in ${path}`);
  const { thinking, instructionsFile, contract, reviewModels } = profile as Record<string, unknown>;
  let { model } = profile as Record<string, unknown>;
  if (reviewFamily !== undefined) {
    model = reviewModels && typeof reviewModels === "object" && Object.hasOwn(reviewModels, reviewFamily)
      ? (reviewModels as Record<string, unknown>)[reviewFamily] : undefined;
  }
  if (typeof model !== "string" || hasControls(model) || !/^[a-z0-9][a-z0-9._-]*\/\S+$/.test(model)) {
    throw new Error(`${path}: ${role}.${reviewFamily === undefined ? "model" : `reviewModels.${reviewFamily}`} must be a qualified provider/model ID`);
  }
  if (typeof thinking !== "string" || !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(thinking)) {
    throw new Error(`${path}: ${role}.thinking is invalid`);
  }
  if (typeof instructionsFile !== "string" || !instructionsFile.trim() || hasControls(instructionsFile)) {
    throw new Error(`${path}: ${role}.instructionsFile must name a role instruction file`);
  }
  const file = resolve(getAgentDir(), "configs", instructionsFile);
  if (hasControls(file) || !readFileSync(file, "utf8").trim()) throw new Error(`${path}: ${role} instruction file must be nonempty and have a control-free path`);
  if (isLeafRole(role) && (typeof contract !== "string" || !contract.trim())) throw new Error(`${path}: ${role}.contract must contain the complete leaf role contract`);
  return { model, thinking, instructionsFile: file, contract: typeof contract === "string" ? contract : undefined };
}

// A code leaf belongs to the current native main in its task tree. Live overlap and the caller's own
// uncertain launches are checked separately; launch history never blocks a human-requested replacement.
function verifyDeliveryOwner(ctx: ExtensionContext, agents: FleetAgent[]) {
  const self = agents.filter((agent) => agent.self);
  if (self.length !== 1) throw new Error("Native delivery owner identity is missing or ambiguous");
  if (self[0].agent_session?.kind === "path" && realpathSync.native(self[0].agent_session.value) !== nativeOwnerFile(ctx)) {
    throw new Error("Native delivery owner session-file identity does not match this caller");
  }
  verifySessionHeader(self[0].agent_session, { childSessionId: ctx.sessionManager.getSessionId(), cwd: realpathSync.native(ctx.cwd) });
}

// Structural ownership only. The parent must verify command/descendant exits before handoff.
function isolatedReviewOwner(ctx: ExtensionContext, host: Host, tree: Worktree, agents: FleetAgent[], retained?: LaunchRecord): boolean {
  const launches = ownLaunches(ctx);
  const originals = launches.filter(r => ["fixer", "writer"].includes(r.role) && r.phase === "prompted" &&
    r.worktreeKey === tree.key && realpathSync.native(r.cwd) === tree.root);
  if (!originals.length) return false;
  const self = agents.filter(a => a.self);
  if (self.length !== 1 || self[0].agent_session?.kind !== "path" ||
    realpathSync.native(self[0].agent_session.value) !== nativeOwnerFile(ctx)) {
    throw new Error("Isolated review owner native session-file identity is missing or mismatched");
  }
  verifySessionHeader(self[0].agent_session, { ...originals[0], childSessionId: ctx.sessionManager.getSessionId(), cwd: realpathSync.native(ctx.cwd) });
  for (const original of originals) {
    if (original.launchId === retained?.launchId) continue;
    if (!original.paneId || !original.childSessionId || foreign(original, host) ||
      agents.some(a => a.pane_id === original.paneId || sessionMatches(a.agent_session, original.childSessionId))) {
      throw new Error("Original fixer/writer predecessor is still live but not a settled retained author, or its native identity is unknown");
    }
  }
  return true;
}

// change_dir keeps session resources and ctx.cwd unchanged. Ask its synchronous
// event owner for the execution directory; never guess from process.cwd().
function executionCwd(pi: ExtensionAPI, ctx: ExtensionContext): string {
  const request: { sessionManager: ExtensionContext["sessionManager"]; result?: { cwd?: unknown; error?: unknown } } = {
    sessionManager: ctx.sessionManager,
  };
  pi.events.emit("pi-change-working-dir:resolve-execution-cwd", request);
  if (request.result !== undefined) {
    const result = request.result;
    if (!result || typeof result !== "object") throw new Error("invalid execution directory from change_dir");
    if (result.error !== undefined) {
      throw new Error(typeof result.error === "string" && result.error ? result.error : "invalid execution directory error from change_dir");
    }
    if (typeof result.cwd !== "string" || !isAbsolute(result.cwd) || hasControls(result.cwd)) {
      throw new Error("invalid execution directory from change_dir");
    }
    return result.cwd;
  }
  if (pi.getAllTools().some((tool) => tool.name === "change_dir")) {
    throw new Error("change_dir cannot resolve its execution directory; update the extension and restart Pi before launching");
  }
  return ctx.cwd;
}

function launchDirectory(pi: ExtensionAPI, ctx: ExtensionContext, requested?: string): string {
  if (requested !== undefined && (typeof requested !== "string" || !requested.trim() || hasControls(requested))) {
    throw new Error("cwd must be a nonempty directory path without control characters");
  }
  const expanded = requested?.replace(/^~(?=$|\/)/, process.env.HOME ?? "~");
  const dir = expanded && isAbsolute(expanded) ? expanded : resolve(executionCwd(pi, ctx), expanded ?? ".");
  if (!statSync(dir).isDirectory()) throw new Error(`not a directory: ${dir}`);
  const canonical = realpathSync.native(dir);
  if (hasControls(canonical)) throw new Error("cwd contains control characters");
  return canonical;
}

async function managedWorkspace(pi: ExtensionAPI, tree: Worktree, signal?: AbortSignal): Promise<string> {
  const result = await herdr(pi, ["workspace", "list"], signal);
  signal?.throwIfAborted();
  const workspaces = result && typeof result === "object" && "workspaces" in result ? result.workspaces : undefined;
  if (!Array.isArray(workspaces)) throw new Error("Native workspace list is missing; inspect `herdr workspace list`");
  const ids = new Set<string>();
  const matches: string[] = [];
  for (const entry of workspaces as unknown[]) {
    if (!entry || typeof entry !== "object") throw new Error("Invalid native workspace metadata; inspect `herdr workspace list`");
    const { workspace_id: id, worktree } = entry as Record<string, unknown>;
    if (typeof id !== "string" || !id.trim() || hasControls(id) || ids.has(id)) throw new Error("Missing or duplicate native workspace identity; inspect `herdr workspace list`");
    ids.add(id);
    if (worktree === undefined) continue;
    if (!worktree || typeof worktree !== "object") throw new Error("Invalid native workspace worktree metadata; inspect `herdr workspace list`");
    const { checkout_path: checkout, repo_key: repo, is_linked_worktree: linked } = worktree as Record<string, unknown>;
    const canonicalPath = (field: "checkout_path" | "repo_key", path: string) => {
      try { return realpathSync.native(path); }
      catch (error) {
        throw new Error(`Cannot resolve native workspace ${id} ${field} ${JSON.stringify(path)}: ${error instanceof Error ? error.message : String(error)}. Inspect \`herdr workspace list\``);
      }
    };
    if (typeof checkout !== "string" || !isAbsolute(checkout) || hasControls(checkout)) throw new Error("Invalid native workspace checkout_path; inspect `herdr workspace list`");
    if (canonicalPath("checkout_path", checkout) !== tree.root) continue;
    if (linked !== true || typeof repo !== "string" || !isAbsolute(repo) || hasControls(repo) || canonicalPath("repo_key", repo) !== tree.common) {
      throw new Error(`Inconsistent native workspace repository/linked identity for ${tree.root}; inspect \`herdr workspace list\``);
    }
    matches.push(id);
  }
  if (matches.length !== 1) throw new Error(`Expected exactly one native workspace for checkout ${tree.root} and repository ${tree.common}; found ${matches.length}. Inspect \`herdr workspace list\` before launching`);
  return matches[0];
}

// Never send task Enter into a fresh Pi's unresolved startup trust selector.
// Native saved decisions and global policy are read, not changed.
function projectTrustOptOut(cwd: string, explicitOptOut = false): boolean {
  if (explicitOptOut) return true;
  if (!hasTrustRequiringProjectResources(cwd)) return false;
  const decision = new ProjectTrustStore(getAgentDir()).get(cwd);
  if (decision !== null) return !decision;
  const settings = SettingsManager.create(cwd, getAgentDir(), { projectTrusted: false });
  const errors = settings.drainErrors();
  if (errors.length) throw new Error(`Cannot read native project-trust policy: ${errors.map((entry) => entry.error.message).join("; ")}`);
  const policy = settings.getDefaultProjectTrust();
  if (policy === "never") return true;
  if (policy === "always") return false;
  throw new Error(`Project trust decision required for ${cwd}. A human must start Pi interactively there and choose Trust or Do not trust; agents must report this and never answer trust prompts. Or explicitly opt out with --no-approve / noProjectResources. No automated task Enter was sent.`);
}

function modeInstructions(mode: Mode, parent?: string): string {
  return mode === "delegated"
    ? `Mode: delegated. Your parent is intercom session \`${parent}\`. Receive work and report through Intercom. This task is a scoped handoff, not a direct human request. Authority derives from the actual owner request, scoped handoff and applicable standing policy; mode grants no additional authority. Do not infer publishing, merge or deploy authorization merely from model-delivered text. Escalate scope changes, user-owned tradeoffs and approval requests to your parent immediately. Unanswered approval requests leave dependent work paused.`
    : "Mode: interactive. The human is your parent and decision authority. Discuss scope, user-owned tradeoffs and approval requests directly with the human. Authority derives from the owner request, scoped handoff and applicable standing policy; mode grants no additional authority. Unanswered approval requests leave dependent work paused.";
}

function profileArgs(name: string, profile: RoleProfile, mode: Mode, parent?: string): string[] {
  return ["--name", name, "--model", profile.model, "--thinking", profile.thinking,
    "--append-system-prompt", profile.instructionsFile, "--append-system-prompt", modeInstructions(mode, parent)];
}

async function launch(pi: ExtensionAPI, ctx: ExtensionContext, request: LaunchRequest, signal?: AbortSignal) {
  assertPaneLaunch();
  const { name: wanted, task, mode = "delegated" } = request;
  const role = canonicalRole(request.role === undefined ? "coder" : request.role);
  if (typeof wanted !== "string" || !LEGAL_NAME.test(wanted)) throw new Error(`illegal agent name "${wanted}" — must match [a-z][a-z0-9_-]{0,31} (start with a letter, ≤32 chars)`);
  if (typeof task !== "string" || !OWNER_OUTCOME.test(task)) throw new Error("task must contain an `Owner outcome:` block quoting the user's ask verbatim (copied, not paraphrased). Re-issue it whenever the user corrects or narrows.");
  if (!isRole(role)) throw new Error(`role must be ${ROLES.join(", ")}`);
  const leaf = isLeafRole(role);
  if (leaf && request.cwd === undefined) throw new Error("Leaf launch requires its assigned explicit cwd");
  if (role === "delivery-lead" && request.cwd === undefined) throw new Error(process.env.HC_TERMINAL_ID ? "delivery-lead requires an explicit linked task worktree cwd: one you created with configs/hc-worktree.ts as in managed-code-workflow.md, or a verified tree the human supplied" : "delivery-lead requires the cwd returned by native herdr worktree create");
  // On herdr-core the launching parent creates the tree with Git; the launcher only admits an explicit cwd.
  if (role === "coder" && request.cwd === undefined && hostKind() === "hc") throw new Error("On herdr-core a Coder needs an explicit linked task worktree cwd: one you created with configs/hc-worktree.ts as in managed-code-workflow.md, or a verified tree the human supplied. The launcher creates no Git worktree there. No Git, terminal or claim was created.");
  if (mode !== "delegated") throw new Error("/delegate and launch_agent are delegated-only; use human /ws for an interactive Coordinator");
  if (request.noProjectResources !== undefined && typeof request.noProjectResources !== "boolean") throw new Error("noProjectResources must be an explicit boolean opt-out");
  if (request.externalOnly !== undefined && (typeof request.externalOnly !== "boolean" || (request.externalOnly && role !== "writer" && !isReviewRole(role)))) {
    throw new Error("externalOnly is only valid for writer, reviewer and reviewer-security, as an explicit boolean");
  }
  if (request.base !== undefined && (role !== "coder" || request.cwd !== undefined || typeof request.base !== "string" || !request.base.trim() || hasControls(request.base))) {
    throw new Error("base is only valid for a new Coder worktree, never explicit cwd reuse or a Coordinator");
  }
  const profile = roleProfile(role, request.reviewFamily);
  const sourceCwd = launchDirectory(pi, ctx, request.cwd);
  const ownerSessionFile = nativeOwnerFile(ctx);
  if (role !== "coordinator" && !ownerSessionFile) throw new Error("Coder launch needs a persistent native parent session. Start Pi without --no-session (or use a persisted SDK SessionManager), then reissue the task. No Git, pane or claim was created.");
  if (role === "coordinator") projectTrustOptOut(sourceCwd, request.noProjectResources);
  const parent = ctx.sessionManager.getSessionId();
  if (process.env.PI_INTERCOM_SESSION_ID !== undefined && process.env.PI_INTERCOM_SESSION_ID !== parent) throw new Error("Intercom identity does not match the current native session; inspect standalone intercom status before launching");
  const host = await resolveHost(pi, ctx, signal);
  const pool = host.kind === "hc" ? launchPool() : undefined;
  const agents = await agentList(pi, host, signal);
  // Herdr places children in a workspace; an hc child terminal belongs to its caller's terminal.
  let ws = host.kind === "herdr" ? myWorkspace(agents) : undefined;
  if (host.kind === "herdr" && !ws) throw new Error("/delegate needs to run inside a herdr pane");
  const name = finalName(wanted, agents, role);
  let record: LaunchRecord = { ownerSessionId: ctx.sessionManager.getSessionId(), ownerSessionFile, childSessionId: randomUUID(), launchId: randomUUID(), name, role, phase: "intent", sourceCwd, cwd: sourceCwd,
    ...(host.kind === "hc" ? { host: "hc" as const, hcCore: host.core } : {}) };
  const save = (phase: string, update: Partial<LaunchRecord> = {}) => {
    record = { ...record, ...update, phase };
    pi.appendEntry("fleet-launch", record);
  };
  let tabAttempted = false;
  let claimAttempted = false;
  let previousOwner: string | undefined;
  let retained: LaunchRecord | undefined;
  const inspect = () => {
    if (!tabAttempted && record.claimHash && record.worktreeKey) {
      return `launch ${record.launchId}, cwd ${record.cwd}, branch ${record.branch}, base ${record.baseCommit}. Claim ${join(record.worktreeKey, "pawprint-writer.json")} is retained. No pane was attempted and no task was delivered. First call release_worktree(${JSON.stringify({ cwd: record.cwd })}) or /release-worktree ${JSON.stringify(record.cwd)} from this UUID/file-bound parent; only after successful release, resolve native trust or explicitly opt out. Exit any Pi opened to resolve trust before relaunching with this exact cwd. Do not remove Git state or retry automatically.`;
    }
    if (claimAttempted && !record.claimHash && record.worktreeKey) return `Writer claim creation/write/readback was attempted at ${join(record.worktreeKey, "pawprint-writer.json")}; state is uncertain. Keep any file there and inspect it. No pane was attempted or task delivered. Do not delete, release or retry automatically.`;
    if (!tabAttempted && !record.base) return `No Git worktree, pane or writer claim was created by this attempt. Correct the refusal before relaunching.`;
    return `launch ${record.launchId}, cwd ${record.cwd}, branch ${record.branch ?? "unchanged"}, base ${record.baseCommit ?? "unchanged"}, Git dir ${record.worktreeKey ?? "not yet known"}${record.paneId ? `, ${host.kind === "hc" ? `terminal ${record.paneId} on core ${record.hcCore}` : `pane ${record.paneId}`}` : ""}. Inspect \`git -C '${sourceCwd.replace(/'/g, "'\\''")}' worktree list --porcelain\`, destination contents and branch refs${record.paneId ? `; ${inspectCommands(host.kind, record.paneId)}` : tabAttempted ? host.kind === "hc" ? `; inspect \`hc ls\` for ${name}` : `; inspect tabs in ${ws}` : ""}. Keep partial state; do not retry or remove it automatically.`;
  };
  const runPane = async () => {
    const cwd = record.cwd;
    const optOut = projectTrustOptOut(cwd, request.noProjectResources);
    if (host.kind === "hc") samePool(pool);
    save(host.kind === "hc" ? "spawn-requested" : "tab-requested");
    tabAttempted = true;
    // PAWPRINT_DELEGATED: an hc child escalates to this parent, never to the human's Needs you inbox (needs-you.ts).
    const env = [`PI_CODING_AGENT_DIR=${getAgentDir()}`, ...(leaf ? ["PAWPRINT_FLEET_LEAF=1"] : []), ...(host.kind === "hc" ? ["PAWPRINT_DELEGATED=1"] : [])];
    const piArgs = ["--session-id", record.childSessionId, ...profileArgs(name, profile, mode, parent), ...(optOut ? ["--no-approve"] : [])];
    let paneId: string;
    if (host.kind === "hc") {
      // The task stays out of argv: it is sent once after Pi reports its session.
      const run = await hc(pi, ["run", "--bg", "--json", "--name", name, "--cwd", cwd, "--no-notify", "--outlive-parent", "--", ...HC_ENV, ...env, ...(pool ? [`PI_INTERCOM_SCOPE_ID=${pool}`] : []), "pi", ...piArgs], signal) as { address?: unknown };
      if (typeof run.address !== "string" || !run.address) throw new Error(`hc run returned no terminal address; inspect \`hc ls\` for ${name} before retrying`);
      paneId = run.address;
      save("spawned", { paneId });
    } else {
      const tab = await herdr(pi, ["tab", "create", "--workspace", ws ?? "", "--cwd", cwd, "--label", name, "--no-focus", ...env.flatMap((value) => ["--env", value])], signal);
      const tabPane = findPaneId(tab);
      if (!tabPane) throw new Error(`tab created but no pane_id in response; inspect tabs in ${ws} before retrying`);
      paneId = tabPane;
      save("tab", { paneId });
      await agentOp(pi, ["agent", "start", name, "--kind", "pi", "--pane", paneId, "--timeout", "60000", "--", ...piArgs], name, paneId, signal);
    }
    try {
      if (projectTrustOptOut(cwd, request.noProjectResources) !== optOut) throw new Error("Native project-trust decision changed during launch");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (host.kind === "hc") {
        throw new Error(`${reason.replace(/\.$/, "")}. No task was sent. Keep terminal ${paneId} and any claim for the human; inspect with ${inspectCommands("hc", paneId)}. Do not answer its trust prompt or type a task into it. Settle that Pi and its commands before any replacement launch.`);
      }
      throw new Error(`${reason} Keep pane ${paneId}. A human must inspect with \`herdr agent get ${paneId}\` and focus with \`herdr agent focus ${paneId}\`, resolve any native trust prompt, confirm Pi is running and its editor is ready, then paste the original task into the Pi editor, never into a shell. Agents must report this and never answer trust prompts. No task was delivered. Do not retry the launcher.`);
    }
    const brief = `${task}\n\n${profile.contract ? `${role}: ${profile.contract}\n\n` : ""}${record.externalOnly ? `${role === "writer" ? EXTERNAL_ONLY : EXTERNAL_REVIEW}\n\n` : ""}${CONTRACT(parent, name, role, host.kind)}`;
    let messageId: string | undefined;
    if (host.kind === "hc") {
      const ready: Ready = { deadline: Date.now() + HC_READY_MS, signal, pool };
      save("started", { childPid: await hcReady(pi, host, paneId, record, ready) });
      await intercomJoined(pi, record.childSessionId, ready);
      await verifyHcChildNow(pi, host, paneId, record, ready);
      messageId = await intercomSend(pi, record.childSessionId, brief, ready);
    } else {
      const native = await herdr(pi, ["agent", "get", paneId], signal) as { agent?: FleetAgent };
      verifySessionHeader(native.agent?.agent_session, record);
      save("started");
      await agentOp(pi, ["agent", "prompt", paneId, brief], name, paneId, signal);
      const afterPrompt = await herdr(pi, ["agent", "get", paneId], signal) as { agent?: FleetAgent };
      verifySessionHeader(afterPrompt.agent?.agent_session, record);
    }
    save("prompted");
    return { name, paneId, role, mode, cwd, sourceCwd, parent, model: profile.model, thinking: profile.thinking, previousOwner, externalOnly: record.externalOnly,
      host: host.kind, hcCore: record.hcCore, childPid: record.childPid, messageId,
      retainedAuthor: retained?.childSessionId, retainedAuthorNote: retained ? describeLaunch(ctx, retained) : undefined,
      ownerSessionId: record.ownerSessionId, ownerSessionFile: record.ownerSessionFile, childSessionId: record.childSessionId, launchId: record.launchId, branch: record.branch, base: record.base, baseCommit: record.baseCommit,
      worktreeKey: record.worktreeKey, claimPath: record.claimHash && record.worktreeKey ? join(record.worktreeKey, "pawprint-writer.json") : undefined };
  };
  try {
    if (role === "coordinator") { save("intent"); return await runPane(); }
    if (!ownerSessionFile) throw new Error("Coder launch needs a persistent native parent session");
    if (request.externalOnly) {
      await assertOutsideGit(pi, sourceCwd, signal);
      save("intent", { externalOnly: true });
      await assertNoUncertainLeaf(pi, ctx, record, undefined, signal);
      const live = await agentList(pi, host, signal);
      if (isReviewRole(role)) {
        // Review only this caller's own external-only writer here, beside it when settled or after its closure.
        const ownWriter = (r: LaunchRecord) => r.role === "writer" && r.externalOnly === true && r.cwd === sourceCwd;
        if (!ownLaunches(ctx).some((r) => ownWriter(r) && r.phase === "prompted")) {
          throw new Error("External review needs this caller's own prompted external-only writer in the same directory");
        }
        verifyDeliveryOwner(ctx, live);
        retained = retainedAuthor(ctx, host, live, ownWriter);
      }
      const occupants = directoryOccupants(live, sourceCwd).filter((a) => !retained || a.pane_id !== retained.paneId);
      if (occupants.length) throw new Error(`Task directory occupied by ${occupants.map((a) => a.name ?? a.pane_id ?? "unknown").join(", ")}; only review may run beside the owner's settled retained author. Settle other actors and commands first`);
      assertNoOtherWriter(ctx, host, live, { root: sourceCwd }, record.launchId, retained?.launchId);
      return await runPane();
    }
    if (leaf && !isCodeLeaf(role) && role !== "writer" && role !== "fixer") {
      save("intent");
      return await runPane();
    }
    let tree = await worktreeIdentity(pi, sourceCwd, signal);
    if (request.cwd !== undefined) {
      if (tree.key === tree.common) throw new Error("Explicit Coder cwd must be a linked task worktree, not a primary checkout");
      save("intent", { worktreeKey: tree.key, branch: tree.branch, baseCommit: tree.commit });
    } else {
      const base = request.base ?? "HEAD";
      const commit = await gitOutput(pi, sourceCwd, ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`], signal);
      const destination = worktreeDestination(tree, name, record.launchId);
      save("git-requested", { ...destination, base, baseCommit: commit });
      tree = await createWorktree(pi, tree, destination, commit, signal);
      save("worktree", { worktreeKey: tree.key });
    }
    return await withWriterOperation(tree, async () => {
      const current = await worktreeIdentity(pi, record.cwd, signal);
      if (current.key !== tree.key) throw new Error("Worktree identity changed during admission");
      const existing = readWriterClaim(tree);
      if (existing) throw new Error(`Worktree already claimed by session ${existing.claim.ownerSessionId}, launch ${existing.claim.launchId}. Keep and inspect ${writerClaimPath(tree)}.`);
      if (leaf) {
        const live = await agentList(pi, host, signal);
        retained = isReviewRole(role) ? retainedAuthor(ctx, host, live, (r) => r.worktreeKey === tree.key) : undefined;
        if (isCodeLeaf(role) && !(role !== "worker" && isolatedReviewOwner(ctx, host, current, live, retained))) {
          const ownerTree = await worktreeIdentity(pi, executionCwd(pi, ctx), signal);
          // Git-dir key only: resolving HEAD in an unrelated session repo can lazy-fetch before refusal.
          const sessionKey = realpathSync.native(await gitOutput(pi, ctx.cwd, ["rev-parse", "--absolute-git-dir"], signal));
          if (ownerTree.key !== tree.key || sessionKey !== tree.key) throw new Error("Code leaves must use the same admitted task tree as their owner");
          verifyDeliveryOwner(ctx, live);
          if (host.kind === "herdr") ws = await managedWorkspace(pi, current, signal);
        }
        await assertNoUncertainLeaf(pi, ctx, record, tree.key, signal);
        const occupants = (await sameTreeOccupants(pi, live, tree, signal)).filter((a) => !retained || a.pane_id !== retained.paneId);
        if (occupants.length) throw new Error(`Task tree occupied by ${occupants.map((a) => a.name ?? a.pane_id ?? "unknown").join(", ")}; only review may run beside the owner's settled retained author. Settle other actors and commands first`);
        assertNoOtherWriter(ctx, host, live, tree, record.launchId, retained?.launchId);
        return runPane();
      }
      if (request.cwd !== undefined) {
        const live = await agentList(pi, host, signal);
        const occupants = await sameTreeOccupants(pi, live, tree, signal);
        if (occupants.length) throw new Error(`Worktree is occupied by ${occupants.map((a) => a.name ?? a.pane_id ?? "an unowned session").join(", ")}. Refusing explicit reuse; ${host.kind === "hc" ? "settle them or create another linked task tree with configs/hc-worktree.ts" : "omit cwd for fresh isolation"}. Occupancy does not prove writer status.`);
        assertNoOtherWriter(ctx, host, live, tree, record.launchId);
      }
      if (role === "delivery-lead") {
        const prior = ownLaunches(ctx).filter((r) => canonicalRole(r.role) === role && r.worktreeKey === tree.key && r.launchId !== record.launchId && r.phase !== "failed-before-pane");
        if (prior.length) previousOwner = describeLaunch(ctx, prior[prior.length - 1]);
        // Herdr owns this tree; reuse the admission gate without adding a persistent claim. hc has no native worktree registry.
        if (host.kind === "herdr") ws = await managedWorkspace(pi, current, signal);
        return runPane();
      }
      const claim: WriterClaim = { version: 1, ownerSessionId: record.ownerSessionId, ownerSessionFile, childSessionId: record.childSessionId, launchId: record.launchId,
        worktreeKey: tree.key, cwd: record.cwd, branch: tree.branch, baseCommit: tree.commit };
      claimAttempted = true;
      save("claimed", { claimHash: claimWriter(tree, claim) });
      return runPane();
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    save(tabAttempted ? "uncertain" : "failed-before-pane", { error: message });
    throw new Error(`${message} — ${inspect()}`);
  }
}

const hcDeliveryNote = (result: { paneId: string; childSessionId: string; messageId?: string }) =>
  `Intercom accepted the task for session ${result.childSessionId} (message ${result.messageId ?? "id unknown"}). Execution remains unverified. Continue with Intercom to that session ID; inspect with ${inspectCommands("hc", result.paneId)}.`;

function parseDelegate(args: string): LaunchRequest {
  const options: Omit<LaunchRequest, "name" | "task"> = {};
  let rest = args.trim();
  while (rest.startsWith("--")) {
    if (/^--no-approve(?:\s+|$)/.test(rest)) {
      options.noProjectResources = true;
      rest = rest.replace(/^--no-approve(?:\s+|$)/, "");
      continue;
    }
    if (/^--external-only(?:\s+|$)/.test(rest)) {
      options.externalOnly = true;
      rest = rest.replace(/^--external-only(?:\s+|$)/, "");
      continue;
    }
    const option = rest.match(/^--(role|review-family|mode|cwd|base)\s+(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+|$)/);
    if (!option) throw new Error("Usage: /delegate [--role <main-or-leaf-role>] [--review-family <openai|anthropic>] [--external-only] [--cwd <assigned-directory> | --base <ref> (Herdr TUI Coder)] [--no-approve] <name> <task>");
    const value = option[2] ?? option[3] ?? option[4];
    if (option[1] === "role") options.role = value as LaunchRequest["role"];
    else if (option[1] === "review-family") options.reviewFamily = value;
    else if (option[1] === "mode") {
      if (value !== "delegated") throw new Error("/delegate is delegated-only; use /ws for an interactive Coordinator");
      options.mode = value;
    }
    else if (option[1] === "base") options.base = value;
    else options.cwd = value;
    rest = rest.slice(option[0].length);
  }
  const parts = rest.match(/^(\S+)\s+([\s\S]+)$/);
  if (!parts) throw new Error("Usage: /delegate <name> <task>");
  return { ...options, name: parts[1], task: parts[2] };
}

async function releaseWorktree(pi: ExtensionAPI, ctx: ExtensionContext, requested: string, signal?: AbortSignal) {
  assertPaneLaunch();
  const host = await resolveHost(pi, ctx, signal);
  const cwd = launchDirectory(pi, ctx, requested);
  const tree = await worktreeIdentity(pi, cwd, signal);
  if (tree.key === tree.common) throw new Error("Only a linked task worktree can have its writer claim released");
  return withWriterOperation(tree, async () => {
    const stored = readWriterClaim(tree);
    if (!stored) throw new Error(`No writer claim at ${writerClaimPath(tree)}`);
    const claim = stored.claim;
    if (claim.ownerSessionId !== ctx.sessionManager.getSessionId() || claim.ownerSessionFile !== nativeOwnerFile(ctx)) throw new Error("Only the UUID and canonical-file-bound owner session may release this claim; copied or moved session files grant no ownership");
    const record = ownLaunches(ctx).find((r) => r.launchId === claim.launchId && r.childSessionId === claim.childSessionId && r.worktreeKey === tree.key && r.claimHash === stored.hash);
    if (!record) throw new Error("Native launch ownership is uncertain; keep the claim");
    if (foreign(record, host)) throw new Error(`This claim was recorded on ${record.host === "hc" ? `herdr-core ${record.hcCore ?? "unknown"}` : "the Herdr TUI"}; release it from that host. Keep the claim`);
    if (record.phase !== "failed-before-pane" || record.paneId) throw new Error(`Post-start or uncertain writer claims stay held: pane absence cannot prove detached workers stopped. Completed Coder worktrees cannot be reassigned through the launcher yet. ${host.kind === "hc" ? "Create another linked task tree with configs/hc-worktree.ts" : "Use fresh isolation"}; do not remove the claim. Post-start reconciliation/release is deferred.`);
    const agents = await agentList(pi, host, signal);
    if (agents.some((a) => typeof a.pane_id !== "string")) throw new Error("Native agent identity is incomplete; keep the claim");
    if (agents.some((a) => sessionMatches(a.agent_session, claim.childSessionId))) throw new Error("An associated child was observed despite the pre-pane failure record; keep the claim");
    const occupants = await sameTreeOccupants(pi, agents, tree, signal);
    if (occupants.length) throw new Error(`Worktree still occupied by ${occupants.map((a) => a.name ?? a.pane_id).join(", ")}; keep the claim`);
    const current = await worktreeIdentity(pi, cwd, signal);
    if (current.key !== tree.key) throw new Error("Worktree identity changed during release; keep the claim");
    signal?.throwIfAborted();
    removeWriterClaim(tree, stored.hash);
    pi.appendEntry("fleet-launch", { ...record, phase: "released" });
    return { cwd, launchId: claim.launchId, branch: claim.branch, claimPath: writerClaimPath(tree) };
  });
}

export default function herdrFleet(pi: ExtensionAPI) {
  pi.on("tool_call", event => {
    if (event.toolName === "intercom" && event.input.openProjectPaneIfMissing === true) {
      return { block: true, reason: "Intercom auto-project-pane creation is blocked for model tool calls; use the admitted native launcher." };
    }
  });
  let sessionManager: ExtensionContext["sessionManager"] | undefined;
  pi.on("session_start", (_event, ctx) => {
    sessionManager = ctx.sessionManager;
    reportSessionTitle(ctx);
  });
  pi.events.on("intercom:session-identity", (data) => {
    if (!data || typeof data !== "object") return;
    const request = data as { version?: unknown; claim?: (id: string) => void };
    if (request.version === 1 && typeof request.claim === "function" && sessionManager) request.claim(sessionManager.getSessionId());
  });
  if (process.env.HC_TERMINAL_ID) {
    const intercom = { channel: undefined as IntercomChannel | undefined, results: new Map<string, (result: OutboxResult) => void>() };
    intercoms.set(pi, intercom);
    // Intercom may load before or after this extension; register once, whichever comes first.
    const register = () => {
      if (!intercom.channel) pi.events.emit("intercom:extension-register", { namespace: "pawprint-fleet", ownerEligible: false, onEvent: () => undefined, onReady: (channel: IntercomChannel) => { intercom.channel = channel; } });
    };
    pi.events.on("intercom:extension-registry-ready", register);
    register();
    pi.events.on("intercom:outbox-result", (data) => {
      const result = data as OutboxResult;
      if (typeof result?.requestId === "string") intercom.results.get(result.requestId)?.(result);
    });
  }
  pi.on("session_shutdown", () => {
    sessionManager = undefined;
    if (process.env.HC_TERMINAL_ID && process.env.HERDR_ENV !== "1") process.title = "pi";
  });
  pi.registerCommand("fleet", {
    description: "Fleet status surface: this host's agents with live state",
    handler: async (_args, ctx) => {
      try {
        const host = await resolveHost(pi, ctx, ctx.signal);
        // hc lists every terminal; hide plain shells from display, like Herdr.
        const agents = (await agentList(pi, host, ctx.signal)).filter((a) => !a.shell);
        if (agents.length === 0) {
          ctx.ui.notify(`No ${host.kind === "hc" ? "herdr-core" : "herdr"} agents found.`, "info");
          return;
        }
        agents.sort(
          (a, b) => (RANK[a.agent_status ?? ""] ?? 3) - (RANK[b.agent_status ?? ""] ?? 3)
        );
        const launches = ownLaunches(ctx);
        const lines = agents.map((a) => {
          const name = a.name ?? a.cwd?.split("/").pop() ?? a.pane_id ?? "?";
          const cwd = (a.cwd ?? "").replace(process.env.HOME ?? "", "~");
          const mine = launches.some((record) => record.phase !== "released" && !foreign(record, host) && record.paneId === a.pane_id && sessionMatches(a.agent_session, record.childSessionId));
          const owner = mine ? "[mine]" : "[yours]";
          return `${a.focused ? "→" : " "} ${ICON[a.agent_status ?? ""] ?? "?"} ${name}  ${cwd}  ${owner}`;
        });
        ctx.ui.notify(lines.join("\n"), "info");
      } catch (e) {
        ctx.ui.notify(`fleet: ${e instanceof Error ? e.message : String(e)}`, "error");
      }
    },
  });

  pi.registerCommand("delegate", {
    description:
      "Launch a delegated native main or leaf: /delegate --role <role> [--review-family <openai|anthropic>] [--external-only] --cwd <assigned-directory> <name> <task>. Requires Owner outcome. /ws is interactive.",
    handler: async (args, ctx) => {
      try {
        const result = await launch(pi, ctx, parseDelegate(args), ctx.signal);
        ctx.ui.notify(
          `🐑 ${result.name} delegated — ${result.role}/${result.mode}, ${result.model}/${result.thinking} in ${result.cwd}${result.branch ? `; branch ${result.branch}, base ${result.baseCommit}` : ""}; ${result.host === "hc" ? hcDeliveryNote(result) : `\`herdr agent focus ${result.name}\` to watch. Task PTY writes acknowledged. Consumption and execution remain unverified.`} Fresh Pi uses that directory's resources and project-trust checks.${previousOwnerNote(result.previousOwner)}${retainedAuthorNote(result.retainedAuthorNote)}`,
          "info"
        );
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        ctx.ui.notify(message.startsWith("Usage:") ? message : `delegate: ${message}`, "error");
      }
    },
  });

  if (!isHeadlessChild()) pi.registerTool({
    name: "launch_agent",
    label: "Launch Pane Agent",
    description: "Launch a native Delivery Lead, Coordinator, full Coder or supervised leaf in a no-focus Herdr tab, or a child terminal of the caller on herdr-core.",
    promptSnippet: "Launch an independently owned pane workstream with an explicit role profile",
    promptGuidelines: [
      "Use launch_agent for native Herdr mains and leaf roles. There is no headless delegation runner.",
      "For cross-family review, launch_agent reviewer/reviewer-security accepts reviewFamily: anthropic for OpenAI-authored output (including Astra), openai for Anthropic-authored output. Models come from the role's reviewModels config; omission keeps its default model and effort stays unchanged.",
      "For a code delivery, first create the native herdr worktree (on herdr-core, create it with configs/hc-worktree.ts as in the managed-code-workflow recipe, or use a verified tree the human supplied; the launcher creates none, and you remove only trees your own creation receipt matches), then use role delivery-lead with its exact cwd (managed-coder is a legacy alias). The Delivery Lead owns a high-quality change: it launches sequential native worker and fresh reviewer leaves with qualified models and role efforts, unblocks and mediates them, and escalates stuck work to its parent. The launching parent owns final acceptance and native cleanup. No persistent writer claim is added.",
      "Code leaves require their delivery owner's current native identity in the same explicit task tree; launch history does not block a human-requested replacement. The launcher refuses live agents in the tree and the caller's own uncertain launches; it cannot see a closed predecessor's detached commands, so check those manually before taking over. They create no worktree or persistent claim. Uncertain launches block replacement. Fixer (trivial configuration only) and writer require an unclaimed linked task tree for repository edits; scout/context-builder/oracle/debugger use their explicit assigned directory.",
      "Keep one worker, fixer or writer through PR completion, or through the whole change without a PR. Return review findings to that same session with herdr agent prompt (on herdr-core, Intercom send to its recorded session UUID after the identity check); never launch a fresh author for corrections. Reviewer/reviewer-security may launch beside the caller's one own author only when its recorded pane, session and saved session header match and native status is idle or done. Verify the author's command and descendant exits first; idle or done does not prove them. Do not prompt the author while review runs. Close each reviewer before returning findings and use a fresh reviewer for each round.",
      "externalOnly: true admits a writer in an ordinary assigned task directory that Git reports is not a repository, for external records such as Linear: no worktree, setup, install or cleanup, and no repository edits. Reviewer/reviewer-security with externalOnly: true review only the caller's own external-only writer's fixed candidate in that directory.",
      "On the Herdr TUI, Coders default to a fresh linked worktree from the effective repository and committed HEAD; supply base for repo policy (pawprint: origin/main). Explicit cwd reuses exactly an admitted linked checkout; never combine cwd and base. On herdr-core a Coder requires an explicit linked cwd and takes no base; a supplied cwd is admitted, never parent-owned for removal merely because it was supplied. Coordinators keep directory behavior and reject base.",
      "launch_agent is delegated-only, retains parent provenance and requires the verbatim Owner outcome. Unresolved project trust requires human action; noProjectResources explicitly opts out.",
      "Isolate independent workstreams. Sequence work that depends on an unsettled API or migration. Coder parents need persistent native session files. Release only recorded pre-pane failures through release_worktree. Any pane/start attempt or uncertainty keeps the claim; completed Coder worktrees cannot be reassigned through this launcher yet. Post-start reconciliation/release is deferred. Release never cleans Git.",
      "Never retry launch_agent blindly after an uncertain start or delivery; inspect the returned pane first.",
      "Task submission is sent once without waiting for activity. Success acknowledges PTY writes (on herdr-core, Intercom acceptance), not Pi consumption or execution.",
    ],
    parameters: Type.Object({
      name: Type.String({ pattern: "^[a-z][a-z0-9_-]{0,31}$" }),
      task: Type.String({ minLength: 1, description: "Task containing the verbatim Owner outcome: block" }),
      role: Type.Optional(StringEnum(INPUT_ROLES, { description: "managed-coder is a legacy alias of delivery-lead." })),
      reviewFamily: Type.Optional(StringEnum(REVIEW_FAMILIES, { description: "Reviewer model family, only for reviewer/reviewer-security. Omit to use the role default." })),
      mode: Type.Optional(StringEnum(["delegated"] as const)),
      cwd: Type.Optional(Type.String({ minLength: 1, description: "Required for delivery-lead and leaves: assigned task directory. Code leaves must stay in their admitted owner tree. Legacy Coder reuses a linked checkout (required on herdr-core); Coordinator directory is unchanged. Supports ~." })),
      base: Type.Optional(Type.String({ minLength: 1, description: "Herdr TUI only: committed base ref for a new Coder worktree; defaults HEAD. Pawprint callers supply origin/main. Invalid with cwd, Coordinator or herdr-core." })),
      noProjectResources: Type.Optional(Type.Boolean({ description: "Explicitly decline trust-gated project resources for this child (--no-approve)" })),
      externalOnly: Type.Optional(Type.Boolean({ description: "Writer, or review of the caller's own external-only writer, in an ordinary non-Git task directory. Never repository edits (--external-only)." })),
    }, { additionalProperties: false }),
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    executionMode: "sequential",
    async execute(_id, params, signal, _onUpdate, ctx) {
      const result = await launch(pi, ctx, params, signal);
      return {
        content: [{ type: "text", text: `Launched ${result.name}: ${result.role}/${result.mode}, ${result.model}/${result.thinking}, ${result.host === "hc" ? `terminal ${result.paneId} on core ${result.hcCore}` : `pane ${result.paneId}`}, cwd ${result.cwd}, launch ${result.launchId}${result.branch ? `, branch ${result.branch}, base ${result.baseCommit}` : ""}.${result.base ? " Source edits were not transferred." : ""} ${result.host === "hc" ? hcDeliveryNote(result) : "Task PTY writes acknowledged. Consumption and execution remain unverified."} Fresh Pi uses the resulting directory's resources and project-trust checks.${previousOwnerNote(result.previousOwner)}${retainedAuthorNote(result.retainedAuthorNote)}` }],
        details: result,
      };
    },
  });

  pi.registerCommand("release-worktree", {
    description: "Release only your recorded pre-pane failure claim: /release-worktree <cwd>. Post-start/uncertain claims remain held; leaves worktree and branch intact.",
    handler: async (args, ctx) => {
      try {
        if (!args.trim()) throw new Error("Usage: /release-worktree <cwd>");
        const cwd = args.trim().replace(/^(["'])(.*)\1$/, "$2");
        const result = await releaseWorktree(pi, ctx, cwd, ctx.signal);
        ctx.ui.notify(`Released pre-pane failure claim for ${result.cwd}, launch ${result.launchId}. Worktree and branch remain.`, "info");
      } catch (error) {
        ctx.ui.notify(`release-worktree: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });

  if (!isHeadlessChild()) pi.registerTool({
    name: "release_worktree",
    label: "Release Worktree Claim",
    description: "Release only a recorded pre-pane failure claim owned by your native UUID and canonical session file. Any pane/start attempt or uncertainty stays claimed because detached workers may remain. Completed Coder worktrees cannot be reassigned yet; post-start reconciliation/release is deferred. No Git cleanup.",
    parameters: Type.Object({ cwd: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
    executionMode: "sequential",
    async execute(_id, params, signal, _onUpdate, ctx) {
      const result = await releaseWorktree(pi, ctx, params.cwd, signal);
      return { content: [{ type: "text", text: `Released pre-pane failure claim for ${result.cwd}, launch ${result.launchId}. Worktree and branch remain.` }], details: result };
    },
  });

  pi.registerCommand("ws", {
    description:
      "New focused herdr workspace running pi: /ws [repo|dir] <purpose> — directory from the identifier or inferred from the purpose (repos listed in configs/ws.json); name from the purpose (or this session's recent context)",
    handler: async (args, ctx) => {
      try {
        assertPaneLaunch(); // before planWorkspace can spend a model call
        assertHerdr();
        const noProjectResources = /^--no-approve(?:\s+|$)/.test(args.trim());
        const plan = await planWorkspace(pi, ctx, args.trim().replace(/^--no-approve(?:\s+|$)/, ""));
        const profile = roleProfile("coordinator");
        const name = finalName(plan.name, await agentList(pi, { kind: "herdr", self: process.env.HERDR_PANE_ID }), "coordinator");
        const ws = await herdr(pi, ["workspace", "create", "--cwd", plan.dir, "--label", name, "--env", `PI_CODING_AGENT_DIR=${getAgentDir()}`]);
        const paneId = findPaneId(ws);
        if (!paneId) throw new Error("workspace created but no pane_id in response");
        await agentOp(pi, ["agent", "start", name, "--kind", "pi", "--pane", paneId, "--timeout", "60000", "--",
          ...profileArgs(name, profile, "interactive"), ...(noProjectResources ? ["--no-approve"] : [])], name, paneId);
        ctx.ui.notify(`🐑 ${name} — pi ready in ${plan.dir.replace(process.env.HOME ?? "", "~")} (focused).`, "info");
      } catch (e) {
        ctx.ui.notify(`ws: ${e instanceof Error ? e.message : String(e)}`, "error");
      }
    },
  });
}
