// herdr-fleet.ts on a herdr-core (hc) host: one host per run, Pi's own process title as the live session proof.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import herdrFleet from "../extensions/herdr-fleet.ts";
import { makeCtx, makePi } from "./harness.mjs";
import { fleetRepo } from "./fleet-fixture.ts";
import { git, mktmp } from "./fixture.ts";
import { setAgentDir } from "./stubs/pi-coding-agent.mjs";

setAgentDir(new URL("../agent", import.meta.url).pathname);
delete process.env.HERDR_ENV;
delete process.env.HERDR_PANE_ID;
process.env.HC_TERMINAL_ID = "t1";
delete process.env.PI_SUBAGENT_CHILD;
delete process.env.PI_INTERCOM_ROOT_SESSION_ID;
delete process.env.PI_INTERCOM_PARENT_SESSION_ID;
delete process.env.PAWPRINT_FLEET_LEAF;
delete process.env.PI_INTERCOM_SESSION_ID;
delete process.env.PI_INTERCOM_SCOPE_ID; // the default pool, whatever pool runs the suite
const task = "Owner outcome:\nKeep source work intact.\n";
const CHILD_PID = 4242;

interface Terminal {
  address: string; name: string; cwd: string; state: string; parent: string | null; pid: number;
  status: { app: string; state: string } | null; foreground: { pid: number; cwd: string; name?: string; argv: string[] } | null;
}

type OutboxResult = { status: string; code?: string; detail?: string; messageId?: string };
interface OutboxRequest { version: number; requestId: string; extensionId: string; extensionName: string; to: string; message: string }

// A fake hc core: `run` creates a child of the caller whose Pi reports its title on the next `get`.
// A fake Intercom: a titled child joins its roster; the outbox answers with `outboxResult`.
function hcParent(cwd: string, sessionId = "hc-owner", options: {
  childTitle?: (id: string, file: string) => string; core?: string;
  intercom?: "loaded" | "missing" | "disconnected"; joinAfter?: number; outboxResult?: OutboxResult | null;
  roster?: (read: () => { id: string }[]) => Promise<{ id: string }[]>;
  // The caller runs under its terminal's shell (hc's `+`): that shell is the foreground and `ps` answers this process table.
  shell?: { pid: number; ps: { code: number; stdout: string } };
} = {}) {
  const sessionFile = join(mktmp("hc-parent"), `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
  writeFileSync(sessionFile, JSON.stringify({ type: "session", id: sessionId, cwd }) + "\n");
  const children = mktmp("hc-children");
  const terminals: Terminal[] = [{
    address: "t1", name: "parent", cwd, state: "live", parent: null, pid: options.shell?.pid ?? process.pid, status: { app: "pi", state: "working" },
    foreground: options.shell ? { pid: options.shell.pid, cwd, name: "fish", argv: ["fish"] } : { pid: process.pid, cwd, argv: ["pi"] },
  }];
  const outbox: OutboxRequest[] = [];
  const pi = makePi({ execImpl: async (cmd: string, args: string[]) => {
    if (cmd === "git") {
      const r = spawnSync(cmd, args, { encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
      return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr, killed: r.signal !== null };
    }
    if (cmd === "ps" && options.shell) {
      assert.deepEqual(args, ["-A", "-o", "pid=,ppid=,pgid=,tpgid="]);
      return { ...options.shell.ps, stderr: options.shell.ps.code ? "ps: unavailable" : "", killed: false };
    }
    assert.equal(cmd, "hc", `only the active host is queried: ${cmd} ${args.join(" ")}`);
    const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "", killed: false });
    if (args[0] === "server") return ok({ core: { id: options.core ?? "core-a" } });
    if (args[0] === "ls") return ok({ terminals: terminals.filter((t) => t.state === "live").map(({ address }) => ({ address })) });
    if (args[0] === "get") {
      const t = terminals.find((x) => x.address === args[1]);
      return t ? ok(t) : { code: 3, stdout: "", stderr: '{"error":{"kind":"not_found"}}', killed: false };
    }
    if (args[0] === "run") {
      const argv = args.slice(args.indexOf("--") + 1);
      const id = argv[argv.indexOf("--session-id") + 1];
      const file = join(children, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
      const address = `t${terminals.length + 1}`;
      const childCwd = args[args.indexOf("--cwd") + 1];
      terminals.push({ address, name: args[args.indexOf("--name") + 1], cwd: childCwd, state: "live", parent: "t1", pid: CHILD_PID,
        status: { app: "pi", state: "idle" },
        foreground: { pid: CHILD_PID, cwd: childCwd, name: "node", argv: [options.childTitle ? options.childTitle(id, file) : `pi session=${id} file=${file}`] } });
      return ok({ address, state: "live", parent: "t1" });
    }
    throw new Error(`unexpected hc ${args.join(" ")}`);
  } });
  const ctx = makeCtx({ cwd, sessionId, sessionFile });
  ctx.sessionManager.getEntries = () => pi.state.entries.map((e: { type: string; data: unknown }) => ({ type: "custom", customType: e.type, data: e.data }));
  let rosterReads = 0;
  if (options.intercom !== "missing") {
    pi.events.on("intercom:extension-register", (registration: { onReady: (channel: unknown) => void }) => registration.onReady({
      snapshot: () => ({ connected: options.intercom !== "disconnected", supported: true }),
      listSessions: async () => {
        rosterReads += 1;
        if (rosterReads <= (options.joinAfter ?? 0)) return [];
        const read = () => terminals.flatMap((t) => /session=([0-9a-f-]{36})/.exec(t.foreground?.argv[0] ?? "")?.slice(1, 2) ?? []).map((id) => ({ id }));
        return options.roster ? options.roster(read) : read();
      },
    }));
    pi.events.on("intercom:outbox-request", (request: OutboxRequest) => {
      outbox.push(request);
      if (options.outboxResult === null) return;
      void pi.events.emit("intercom:outbox-result", { version: 1, requestId: request.requestId, ...(options.outboxResult ?? { status: "sent", messageId: "msg-1" }) });
    });
  }
  herdrFleet(pi);
  const launch = (params: Record<string, unknown>, signal?: AbortSignal) => pi.tools.launch_agent.execute("launch", { name: "scout", task, ...params }, signal, undefined, ctx);
  const hcCalls = () => pi.execCalls.filter((call: string[]) => call[0] === "hc").map((call: string[]) => call.slice(1));
  return { pi, ctx, terminals, outbox, launch, hcCalls, sessionFile, rosterReads: () => rosterReads };
}

function linked() {
  const { dir, source } = fleetRepo();
  const cwd = join(dir, "task");
  git(source, "worktree", "add", "-q", "-b", "task", cwd);
  return realpathSync.native(cwd);
}

test("hc: a leaf runs as the caller's child terminal and gets the brief once, after Pi reports its session", async () => {
  const dir = realpathSync.native(mktmp("hc-scout"));
  const parent = hcParent(dir);
  const result = await parent.launch({ role: "scout", cwd: dir });
  const record = parent.pi.state.entries.at(-1).data;
  const run = parent.hcCalls().find((call: string[]) => call[0] === "run");
  assert.deepEqual(run.slice(0, run.indexOf("--") + 1), ["run", "--bg", "--json", "--name", "scout", "--cwd", dir, "--no-notify", "--outlive-parent", "--"]);
  const argv = run.slice(run.indexOf("--") + 1);
  assert.deepEqual(argv.slice(0, 15), ["/usr/bin/env", "-u", "HERDR_ENV", "-u", "HERDR_PANE_ID", "-u", "HERDR_TAB_ID", "-u", "HERDR_WORKSPACE_ID", "-u", "HERDR_SOCKET_PATH", "-u", "HERDR_BIN_PATH", "-u", "PI_INTERCOM_SCOPE_ID"], "an absolute program is never an hc template; children never inherit Herdr metadata or the core's Intercom pool");
  assert.deepEqual(argv.slice(15, 20), [`PI_CODING_AGENT_DIR=${new URL("../agent", import.meta.url).pathname}`, "PAWPRINT_FLEET_LEAF=1", "PAWPRINT_DELEGATED=1", "pi", "--session-id"], "the default pool stays unset; no PI_SPAWNED_BY export; delegated children escalate to their parent, not the Needs you inbox");
  assert.equal(argv[20], record.childSessionId);
  assert.ok(argv.at(-1).includes("Your parent is intercom session `hc-owner`"), "parent tracking stays in the mode instructions");
  assert.ok(!argv.some((arg: string) => arg.includes("Keep source work intact")), "the brief never enters durable process argv");
  assert.equal(parent.outbox.length, 1, "one Intercom outbox send, addressed to the child's full session UUID");
  assert.deepEqual([parent.outbox[0].version, parent.outbox[0].to, parent.outbox[0].extensionId], [1, record.childSessionId, "pawprint-fleet"]);
  assert.ok(parent.outbox[0].message.startsWith(task));
  assert.ok(parent.outbox[0].message.includes("report ONCE to intercom session `hc-owner`"));
  assert.deepEqual(parent.hcCalls().map((call: string[]) => call[0] === "get" ? `get ${call[1]}` : call[0]),
    ["server", "get t1", "ls", "get t1", "run", "get t2", "server", "get t2"], "the identity check is the last read before the send; no terminal input");
  assert.deepEqual([record.phase, record.host, record.hcCore, record.paneId, record.childPid], ["prompted", "hc", "core-a", "t2", CHILD_PID]);
  assert.equal(result.details.host, "hc");
  assert.match(result.content[0].text, /Intercom accepted the task for session [0-9a-f-]{36} \(message msg-1\)/);
  assert.doesNotMatch(result.content[0].text, /hc send/);
  assert.match(result.content[0].text, /hc get t2/);
});

test("hc: both host tuples are ambiguous and refused before any host query", async () => {
  const dir = realpathSync.native(mktmp("hc-ambiguous"));
  const parent = hcParent(dir);
  process.env.HERDR_ENV = "1";
  process.env.HERDR_PANE_ID = "wH:p1";
  try {
    await assert.rejects(parent.launch({ role: "scout", cwd: dir }), /Both Herdr .* and herdr-core .* are set/);
    await parent.pi.commands.fleet.handler("", parent.ctx);
    assert.match(parent.ctx.notes.at(-1).msg, /Both Herdr/);
  } finally {
    delete process.env.HERDR_ENV;
    delete process.env.HERDR_PANE_ID;
  }
  assert.deepEqual(parent.pi.execCalls, []);
});

// hc's `+` runs `fish -lic 'command pi; exec fish -li'`: fish stays the foreground group, and Pi is its child in that group.
// Fake PIDs above this Pi and the fake child, so no fixture row can be this Pi or each other.
const [SHELL_PID, OTHER_PID, PEER_PID, BACKGROUND_PGID, SWAP_PID] = [1, 2, 3, 4, 5].map((n) => Math.max(process.pid, CHILD_PID) + n);
const table = (...rows: number[][]) => ({ code: 0, stdout: rows.map((row) => row.map((n) => String(n).padStart(6)).join(" ")).join("\n") + "\n" });
const wrapped = [process.pid, SHELL_PID, SHELL_PID, SHELL_PID];
const shellRow = [SHELL_PID, 1, SHELL_PID, SHELL_PID];

test("hc: a caller terminal whose foreground is another process is not this Pi's host", async () => {
  const dir = realpathSync.native(mktmp("hc-unbound"));
  // This Pi runs under another process in another group, as a Pi bash-tool command would.
  const parent = hcParent(dir, "hc-owner", { shell: { pid: SHELL_PID, ps: table(shellRow, [process.pid, OTHER_PID, OTHER_PID, -1], [OTHER_PID, SHELL_PID, SHELL_PID, SHELL_PID]) } });
  await assert.rejects(parent.launch({ role: "scout", cwd: dir }), /not bound to this Pi process/);
  assert.ok(!parent.hcCalls().some((call: string[]) => call[0] === "run"));
});

test("hc: a Pi its terminal's shell started in the shell's foreground group is that terminal's caller", async () => {
  const cwd = linked();
  // A Pi bash-tool command is detached into its own group: no claim on the terminal.
  const shell = { pid: SHELL_PID, ps: table(shellRow, wrapped, [OTHER_PID, process.pid, OTHER_PID, -1]) };
  const lead = hcParent(cwd, "hc-lead", { shell });
  await lead.launch({ name: "implementation", role: "worker", cwd });
  assert.equal(lead.pi.state.entries.at(-1).data.phase, "prompted", "the owner check finds this Pi's own session on its terminal, and skips it as an occupant");
  assert.equal(lead.terminals[1].parent, "t1");
  await lead.pi.commands.fleet.handler("", lead.ctx);
  assert.match(lead.ctx.notes.at(-1).msg, /⚙ parent .*\[yours\]/, "the caller's own terminal is listed, not hidden as a plain shell");
});

test("hc: a shell-started binding without proof from the process table is refused before any terminal", async () => {
  const cases: [string, { code: number; stdout: string }, RegExp][] = [
    ["a Pi in another group of that shell", table(shellRow, [process.pid, SHELL_PID, process.pid, process.pid]), /not bound to this Pi process/],
    ["a Pi whose group is in the background", table(shellRow, [process.pid, SHELL_PID, SHELL_PID, BACKGROUND_PGID]), /not bound to this Pi process/],
    ["two children in the shell's foreground group", table(shellRow, wrapped, [PEER_PID, SHELL_PID, SHELL_PID, SHELL_PID]), /ambiguous/],
    ["no row for this Pi", table(shellRow), /process table has no row for this Pi/],
    ["a malformed table", { code: 0, stdout: `${process.pid} ${SHELL_PID} x ${SHELL_PID}\n` }, /process table is malformed/],
    ["an empty table", { code: 0, stdout: "" }, /process table is malformed/],
    ["ps unavailable", { code: 1, stdout: "" }, /process table is unavailable: ps: unavailable/],
  ];
  for (const [name, ps, error] of cases) {
    const dir = realpathSync.native(mktmp("hc-wrapped"));
    const parent = hcParent(dir, "hc-owner", { shell: { pid: SHELL_PID, ps } });
    await assert.rejects(parent.launch({ role: "scout", cwd: dir }), error, name);
    assert.ok(!parent.hcCalls().some((call: string[]) => call[0] === "run"), name);
    await parent.pi.commands.fleet.handler("", parent.ctx);
    assert.match(parent.ctx.notes.at(-1).msg, error, `${name}: /fleet`);
  }
});

test("hc: a caller binding that changes after host resolution is refused before any terminal or skipped occupant", async () => {
  // After resolveHost's reads, the caller terminal's foreground moves to another process, or the shell gains a second child in its group.
  const changes: [string, (parent: ReturnType<typeof hcParent>, shell: { pid: number; ps: { code: number; stdout: string } }) => void, RegExp][] = [
    ["direct foreground swap", (parent) => { parent.terminals[0].foreground!.pid = SWAP_PID; }, new RegExp(`no longer bound to this Pi process \\(foreground pid ${SWAP_PID}, bound ${process.pid}\\)`)],
    ["wrapped foreground swap", (parent) => { parent.terminals[0].foreground!.pid = SWAP_PID; }, new RegExp(`no longer bound to this Pi process \\(foreground pid ${SWAP_PID}, bound ${SHELL_PID}\\)`)],
    ["wrapped group ambiguity", (_parent, shell) => { shell.ps = table(shellRow, wrapped, [PEER_PID, SHELL_PID, SHELL_PID, SHELL_PID]); }, new RegExp(`ambiguous, 2 children of foreground process ${SHELL_PID} share its group \\(${process.pid}, ${PEER_PID}\\)`)],
  ];
  for (const [name, change, error] of changes) {
    for (const role of ["delivery-lead", "worker"]) {
      const cwd = linked();
      const shell = { pid: SHELL_PID, ps: table(shellRow, wrapped) };
      const parent = hcParent(cwd, "hc-lead", name.startsWith("direct") ? {} : { shell });
      const exec = parent.pi.execImpl;
      let resolved = false;
      parent.pi.execImpl = async (cmd: string, args: string[]) => {
        const result = await exec(cmd, args);
        // resolveHost ends with `hc get t1` (direct) or its `ps` (wrapped); everything later reads the changed binding.
        if (!resolved && (name.startsWith("direct") ? cmd === "hc" && args[0] === "get" : cmd === "ps")) { resolved = true; change(parent, shell); }
        return result;
      };
      await assert.rejects(parent.launch({ name: "next", role, cwd }), error, `${name}: ${role}`);
      assert.ok(!parent.hcCalls().some((call: string[]) => call[0] === "run"), `${name}: ${role}`);
    }
  }
});

test("hc: a child title for another session, or a non-root process, is uncertain and gets no task", async () => {
  for (const childTitle of [(_id: string, file: string) => `pi session=00000000-0000-4000-8000-000000000000 file=${file}`]) {
    const dir = realpathSync.native(mktmp("hc-mismatch"));
    const parent = hcParent(dir, "hc-owner", { childTitle });
    await assert.rejects(parent.launch({ role: "scout", cwd: dir }), /session identity is missing or mismatched[\s\S]*hc get t2/);
    assert.deepEqual(parent.outbox, []);
    assert.equal(parent.pi.state.entries.at(-1).data.phase, "uncertain");
  }
  const dir = realpathSync.native(mktmp("hc-nonroot"));
  const parent = hcParent(dir);
  const exec = parent.pi.execImpl;
  parent.pi.execImpl = async (cmd: string, args: string[]) => {
    const result = await exec(cmd, args);
    const child = parent.terminals[1];
    if (child) child.pid = CHILD_PID - 1; // The titled process is not the program the launch started.
    return result;
  };
  await assert.rejects(parent.launch({ role: "scout", cwd: dir }), /not the process this launch started/);
  assert.deepEqual(parent.outbox, []);
});

test("hc: a child that finishes or blocks before reporting gets no task", async () => {
  for (const [state, status, error] of [["finished", null, /is finished/], ["live", { app: "pi", state: "blocked" }, /blocked before reporting/]] as const) {
    const dir = realpathSync.native(mktmp("hc-early"));
    const parent = hcParent(dir, "hc-owner", { childTitle: () => "pi" });
    const exec = parent.pi.execImpl;
    parent.pi.execImpl = async (cmd: string, args: string[]) => {
      const result = await exec(cmd, args);
      const child = parent.terminals[1];
      if (child) Object.assign(child, { state, status });
      return result;
    };
    await assert.rejects(parent.launch({ role: "scout", cwd: dir }), error);
    assert.deepEqual(parent.outbox, []);
  }
});

test("hc: records from another host or core are never observed live here, so they block their tree", async () => {
  for (const foreign of [{ paneId: "wH:p9" }, { paneId: "t9", host: "hc", hcCore: "core-b" }]) {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "pawprint-hc-external-")));
    after(() => rmSync(dir, { recursive: true, force: true }));
    const parent = hcParent(dir);
    parent.pi.appendEntry("fleet-launch", { ownerSessionId: "hc-owner", ownerSessionFile: realpathSync.native(parent.sessionFile), childSessionId: "old-child",
      launchId: "old-launch", name: "writer", role: "writer", phase: "prompted", sourceCwd: dir, cwd: dir, externalOnly: true, ...foreign });
    await assert.rejects(parent.launch({ name: "writer", role: "writer", cwd: dir, externalOnly: true }), /Another agent may still write/);
    assert.ok(!parent.hcCalls().some((call: string[]) => call[0] === "run"));
  }
});

test("hc: a Delivery Lead and its worker use the tree without Herdr workspace placement", async () => {
  const cwd = linked();
  const parent = hcParent(cwd);
  await parent.launch({ name: "lead", role: "delivery-lead", cwd });
  const lead = parent.pi.state.entries.at(-1).data;
  assert.equal(lead.phase, "prompted");
  assert.ok(!parent.outbox[0].message.includes("hc kill"), "Delivery Leads stay idle for their parent");
  // The Delivery Lead becomes the caller in its own child terminal.
  const owner = hcParent(cwd, lead.childSessionId);
  await owner.launch({ name: "implementation", role: "worker", cwd });
  assert.equal(owner.pi.state.entries.at(-1).data.phase, "prompted");
});

test("hc: the parent keeps closure of every role; no brief tells a child to close its own terminal", async () => {
  const dir = realpathSync.native(mktmp("hc-coordinator"));
  const parent = hcParent(dir);
  await parent.launch({ name: "plan", role: "coordinator", cwd: dir });
  const cwd = linked();
  await parent.launch({ name: "impl", role: "coder", cwd });
  assert.equal(parent.outbox.length, 2);
  for (const { message } of parent.outbox) {
    assert.ok(!message.includes("hc kill") && !message.includes("close your own"), message);
    assert.ok(message.includes("the launching parent owns native closure and cleanup"), message);
  }
});

test("hc: /fleet lists this core's terminals, hides plain shells and marks only this caller's launches", async () => {
  const dir = realpathSync.native(mktmp("hc-fleet"));
  const parent = hcParent(dir);
  await parent.launch({ role: "scout", cwd: dir });
  parent.terminals.push({ address: "t9", name: "shell", cwd: dir, state: "live", parent: null, pid: 9001, status: null,
    foreground: { pid: 9001, cwd: dir, name: "zsh", argv: ["-zsh"] } });
  await parent.pi.commands.fleet.handler("", parent.ctx);
  const lines = parent.ctx.notes.at(-1).msg.split("\n").map((line: string) => line.trim());
  assert.deepEqual(lines.sort(), ["⚙ parent  " + dir.replace(process.env.HOME ?? "", "~") + "  [yours]", "○ scout  " + dir.replace(process.env.HOME ?? "", "~") + "  [mine]"].sort());
});

test("hc: Pi reports its current session in its process title and clears it on shutdown", async () => {
  const dir = realpathSync.native(mktmp("hc-title"));
  const pi = makePi();
  herdrFleet(pi);
  const sessionFile = join(dir, "2026-01-01T00-00-00-000Z_title-session.jsonl");
  const before = process.title;
  try {
    await pi.emit("session_start", { reason: "startup" }, makeCtx({ cwd: dir, sessionId: "title-session", sessionFile }));
    // libuv may truncate to the original argv size; the title is either exact or no proof at all.
    assert.ok([`pi session=title-session file=${sessionFile}`, "pi session=title-session", "pi"].includes(process.title), process.title);
    await pi.emit("session_shutdown", { reason: "quit" }, makeCtx({ cwd: dir }));
    assert.equal(process.title, "pi");
    process.title = before;
    process.env.HERDR_ENV = "1";
    await pi.emit("session_start", { reason: "startup" }, makeCtx({ cwd: dir, sessionId: "title-session", sessionFile }));
    assert.equal(process.title, before, "an ambiguous host tuple reports nothing");
  } finally {
    delete process.env.HERDR_ENV;
    process.title = before;
  }
});

test("hc: /ws is a Herdr TUI command and is refused before planning", async () => {
  const parent = hcParent(realpathSync.native(mktmp("hc-ws")));
  await parent.pi.commands.ws.handler("pawprint tidy the docs", parent.ctx);
  assert.match(parent.ctx.notes.at(-1).msg, /unavailable in a herdr-core terminal/);
  assert.deepEqual(parent.pi.execCalls, []);
});

test("hc: a Coder or Delivery Lead without a linked cwd is refused before any Git, terminal or claim", async () => {
  const cwd = linked();
  const parent = hcParent(cwd);
  const worktreesBefore = git(cwd, "worktree", "list", "--porcelain");
  await assert.rejects(parent.launch({ name: "impl", role: "coder" }), /On herdr-core a Coder needs an explicit linked task worktree cwd: one you created with configs\/hc-worktree\.ts[\s\S]*or a verified tree the human supplied[\s\S]*creates no Git worktree/);
  await assert.rejects(parent.launch({ name: "lead", role: "delivery-lead" }), /delivery-lead requires an explicit linked task worktree cwd: one you created with configs\/hc-worktree\.ts[\s\S]*or a verified tree the human supplied/);
  assert.deepEqual(parent.pi.execCalls, []);
  assert.equal(git(cwd, "worktree", "list", "--porcelain"), worktreesBefore);
});

test("hc: shipped guidance keeps tree creation with the launching parent and every Git removal non-force with untracked files visible", () => {
  const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const sources = ["AGENTS.md", "README.md", "agent/AGENTS.md", "agent/configs/delegation.md", "agent/configs/managed-code-workflow.md",
    "agent/configs/delivery-lead.md", "agent/configs/session-role-coder.md", "agent/configs/session-role-coordinator.md", "extensions/herdr-fleet.ts"].map((path) => [path, read(path)] as const);
  const guidelines = hcParent(realpathSync.native(mktmp("hc-guide"))).pi.tools.launch_agent.promptGuidelines.join("\n");
  for (const [path, text] of [...sources, ["launch_agent guidelines", guidelines] as const]) {
    assert.doesNotMatch(text, /owner supplies|its owner supplied|create no tree|agents create no worktree|no Git worktree authority|ask the owner for another linked task tree/i, path);
    // showUntrackedFiles=no would let a non-force removal delete untracked files.
    for (const [command] of text.matchAll(/git -C \S+ (?:-c \S+ )?worktree remove[^`\n]*/g)) {
      assert.match(command, /-c status\.showUntrackedFiles=all worktree remove/, `${path}: ${command}`);
      assert.doesNotMatch(command, /--force|\s-f\b/, `${path}: ${command}`);
    }
  }
  assert.match(read("agent/configs/managed-code-workflow.md"), /node <agent-dir>\/configs\/hc-worktree\.ts remove <receipt file> <receipt sha256>/, "hc removal goes through the checked helper");
  assert.match(read("agent/AGENTS.md"), /on hc the launching parent instead runs the recipe's `node <agent-dir>\/configs\/hc-worktree\.ts remove <receipt> <sha256>`/);
});

test("hc: every live terminal occupies its tree, including a plain shell that may be running a script", async () => {
  // Another parent's child whose Pi has not reported a session yet.
  const cwd = linked();
  const parent = hcParent(cwd);
  parent.terminals.push({ address: "t7", name: "other-child", cwd, state: "live", parent: "t6", pid: 7001, status: null,
    foreground: { pid: 7002, cwd, name: "node", argv: ["node"] } });
  await assert.rejects(parent.launch({ name: "lead", role: "delivery-lead", cwd }), /occupied by other-child/);
  assert.ok(!parent.hcCalls().some((call: string[]) => call[0] === "run"));
  const shellTree = linked();
  const withShell = hcParent(shellTree);
  withShell.terminals.push({ address: "t7", name: "shell", cwd: shellTree, state: "live", parent: null, pid: 7001, status: null,
    foreground: { pid: 7001, cwd: shellTree, name: "zsh", argv: ["-zsh"] } });
  await assert.rejects(withShell.launch({ name: "lead", role: "delivery-lead", cwd: shellTree }), /occupied by shell/);
  // An explicit Coder reuse on hc names a recovery that exists there.
  await assert.rejects(withShell.launch({ name: "impl", role: "coder", cwd: shellTree }), (error: Error) =>
    /occupied by shell\. Refusing explicit reuse; settle them or create another linked task tree with configs\/hc-worktree\.ts\./.test(error.message) && !/omit cwd/.test(error.message));
  assert.ok(!withShell.hcCalls().some((call: string[]) => call[0] === "run"));
});

test("hc: delivery needs the child at the recorded cwd on the recorded core", async () => {
  const dir = realpathSync.native(mktmp("hc-cwd"));
  const elsewhere = realpathSync.native(mktmp("hc-elsewhere"));
  const parent = hcParent(dir);
  const exec = parent.pi.execImpl;
  parent.pi.execImpl = async (cmd: string, args: string[]) => {
    const result = await exec(cmd, args);
    const child = parent.terminals[1];
    if (child?.foreground) child.foreground.cwd = elsewhere;
    return result;
  };
  await assert.rejects(parent.launch({ role: "scout", cwd: dir }), /is not running in/);
  assert.deepEqual(parent.outbox, []);
  const options = { core: "core-a" };
  const moved = hcParent(dir, "hc-owner", options);
  const movedExec = moved.pi.execImpl;
  moved.pi.execImpl = async (cmd: string, args: string[]) => {
    const result = await movedExec(cmd, args);
    if (args[0] === "run") options.core = "core-b"; // the core restarted under the same session name
    return result;
  };
  await assert.rejects(moved.launch({ role: "scout", cwd: dir }), /identity changed from core-a/);
  assert.deepEqual(moved.outbox, []);
});

test("hc: a pre-pane claim recorded on another core stays held there", async () => {
  const cwd = linked();
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi/settings.json"), "{}");
  const options = { core: "core-a" };
  const parent = hcParent(cwd, "hc-owner", options);
  await assert.rejects(parent.launch({ name: "impl", role: "coder", cwd }), /Project trust decision required/);
  assert.equal(parent.pi.state.entries.at(-1).data.phase, "failed-before-pane");
  const release = () => parent.pi.tools.release_worktree.execute("release", { cwd }, undefined, undefined, parent.ctx);
  options.core = "core-b";
  await assert.rejects(release(), /recorded on herdr-core core-a; release it from that host/);
  options.core = "core-a";
  await release();
  assert.equal(parent.pi.state.entries.at(-1).data.phase, "released");
});

test("hc: review runs beside the settled retained author only while it is the recorded process at the recorded cwd", async () => {
  for (const moved of [false, true]) {
    const cwd = linked();
    const lead = hcParent(cwd, "hc-lead");
    await lead.launch({ name: "implementation", role: "worker", cwd });
    const worker = lead.pi.state.entries.at(-1).data;
    const terminal = lead.terminals[1];
    const file = terminal.foreground!.argv[0].split(" file=")[1];
    writeFileSync(file, JSON.stringify({ type: "session", id: worker.childSessionId, cwd }) + "\n");
    terminal.status = { app: "pi", state: "done" };
    if (moved) terminal.foreground!.cwd = realpathSync.native(mktmp("hc-moved"));
    const review = lead.launch({ name: "review", role: "reviewer", cwd });
    if (moved) await assert.rejects(review, /Another agent may still write|occupied/);
    else {
      await review;
      assert.equal(lead.pi.state.entries.at(-1).data.phase, "prompted");
    }
  }
});

test("hc: the task waits for the child to join Intercom, then goes once through the outbox", async () => {
  const dir = realpathSync.native(mktmp("hc-join"));
  const parent = hcParent(dir, "hc-owner", { joinAfter: 2 });
  await parent.launch({ role: "scout", cwd: dir });
  assert.equal(parent.rosterReads(), 3);
  assert.equal(parent.outbox.length, 1);
  assert.equal(parent.pi.state.entries.at(-1).data.phase, "prompted");
});

test("hc: missing or disconnected Intercom is a readiness failure: no task, no terminal input", async () => {
  for (const intercom of ["missing", "disconnected"] as const) {
    const dir = realpathSync.native(mktmp(`hc-${intercom}`));
    const parent = hcParent(dir, "hc-owner", { intercom });
    await assert.rejects(parent.launch({ role: "scout", cwd: dir }),
      intercom === "missing" ? /Intercom is not loaded in this Pi.*No task was sent/s : /Intercom is not connected to its broker.*No task was sent/s);
    assert.deepEqual(parent.outbox, []);
    assert.ok(!parent.hcCalls().some((call: string[]) => call[0] === "send"));
    assert.equal(parent.pi.state.entries.at(-1).data.phase, "uncertain");
    assert.equal(parent.terminals.length, 2, "the child terminal is kept for inspection");
  }
});

test("hc: an outbox refusal is reported as not sent; an outbox failure as unknown; neither is retried", async () => {
  const dir = realpathSync.native(mktmp("hc-refused"));
  const refused = hcParent(dir, "hc-owner", { outboxResult: { status: "blocked", code: "target_not_found", detail: "Session x is not currently connected." } });
  await assert.rejects(refused.launch({ role: "scout", cwd: dir }), /Intercom did not send the task: blocked target_not_found: Session x is not currently connected\./);
  assert.equal(refused.outbox.length, 1);

  const other = realpathSync.native(mktmp("hc-failed"));
  const failed = hcParent(other, "hc-owner", { outboxResult: { status: "failed", code: "delivery_failed", detail: "Receiver did not confirm receipt within 5000ms" } });
  await assert.rejects(failed.launch({ role: "scout", cwd: other }), /Intercom reported failed delivery_failed: Receiver did not confirm receipt within 5000ms\. The task may have reached session [0-9a-f-]{36}; inspect it before any resend/);
  assert.equal(failed.outbox.length, 1);
  assert.equal(failed.pi.state.entries.at(-1).data.phase, "uncertain");
});

// Holds one hc read open until the test releases it; never real time.
function stallOn(parent: ReturnType<typeof hcParent>, match: (args: string[]) => boolean, onStall: () => void = () => undefined) {
  const exec = parent.pi.execImpl;
  let stalled = false;
  parent.pi.execImpl = async (cmd: string, args: string[]) => {
    if (cmd === "hc" && !stalled && match(args)) { stalled = true; onStall(); return new Promise(() => undefined); }
    return exec(cmd, args);
  };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("hc: cancelling during a stalled title read or roster read sends no task, now or later", async () => {
  for (const stage of ["title", "roster"] as const) {
    const dir = realpathSync.native(mktmp(`hc-cancel-${stage}`));
    const stop = new AbortController();
    const parent = hcParent(dir, "hc-owner", stage === "roster" ? { roster: () => { stop.abort(); return new Promise(() => undefined); } } : {});
    if (stage === "title") stallOn(parent, (args) => args[0] === "get" && args[1] === "t2", () => setImmediate(() => stop.abort()));
    await assert.rejects(parent.launch({ role: "scout", cwd: dir }, stop.signal),
      stage === "title" ? /Waiting for Pi in terminal t2 to report session [0-9a-f-]{36}: cancelled\. No task was sent/ : /Waiting for session [0-9a-f-]{36} to join Intercom: cancelled\. No task was sent/);
    for (let i = 0; i < 5; i += 1) await tick();
    assert.deepEqual(parent.outbox, [], `${stage}: no emit continues after cancellation`);
    assert.equal(parent.pi.state.entries.at(-1).data.phase, "uncertain");
  }
});

test("hc: a positive read that returns after the readiness limit sends no task", async (t) => {
  const dir = realpathSync.native(mktmp("hc-late"));
  const now = Date.now.bind(Date);
  let skew = 0;
  t.mock.method(Date, "now", () => now() + skew);
  const parent = hcParent(dir, "hc-owner", { roster: async (read) => { skew = 61_000; return read(); } });
  await assert.rejects(parent.launch({ role: "scout", cwd: dir }), /Waiting for session [0-9a-f-]{36} to join Intercom: the 60 s readiness limit passed\. No task was sent/);
  assert.deepEqual(parent.outbox, []);
});

test("hc: cancellation that lands during the final identity read stops the send", async () => {
  const dir = realpathSync.native(mktmp("hc-cancel-final"));
  const stop = new AbortController();
  const parent = hcParent(dir);
  const exec = parent.pi.execImpl;
  let childReads = 0;
  parent.pi.execImpl = async (cmd: string, args: string[]) => {
    const result = await exec(cmd, args);
    if (args[0] === "get" && args[1] === "t2" && ++childReads === 2) stop.abort(); // the identity check just before the send
    return result;
  };
  await assert.rejects(parent.launch({ role: "scout", cwd: dir }, stop.signal), /Identity check of terminal t2: cancelled\. No task was sent/);
  assert.deepEqual(parent.outbox, []);
});

test("hc: cancellation after the outbox send leaves delivery unknown, with no recall or retry", async () => {
  const dir = realpathSync.native(mktmp("hc-cancel-after"));
  const stop = new AbortController();
  const parent = hcParent(dir, "hc-owner", { outboxResult: null });
  const launched = parent.launch({ role: "scout", cwd: dir }, stop.signal);
  while (parent.outbox.length === 0) await tick();
  stop.abort();
  await assert.rejects(launched, /Cancelled after the task was handed to the Intercom outbox \(request [0-9a-f-]{36}\)\. The task may have reached session [0-9a-f-]{36}; inspect it before any resend/);
  for (let i = 0; i < 5; i += 1) await tick();
  assert.equal(parent.outbox.length, 1);
  assert.equal(parent.pi.state.entries.at(-1).data.phase, "uncertain");
});

test("hc: a trust change during launch keeps the terminal for the human and offers no task paste", async () => {
  const dir = realpathSync.native(mktmp("hc-trust"));
  const parent = hcParent(dir);
  const exec = parent.pi.execImpl;
  parent.pi.execImpl = async (cmd: string, args: string[]) => {
    const result = await exec(cmd, args);
    if (args[0] === "run") { mkdirSync(join(dir, ".pi"), { recursive: true }); writeFileSync(join(dir, ".pi/settings.json"), "{}"); }
    return result;
  };
  await assert.rejects(parent.launch({ role: "scout", cwd: dir }), (error: Error) =>
    /Project trust decision required[\s\S]*No task was sent\. Keep terminal t2 and any claim for the human; inspect with `hc get t2` and `hc read t2 --lines 120`\. Do not answer its trust prompt or type a task into it\. Settle that Pi and its commands before any replacement launch\./.test(error.message)
      && !/paste/.test(error.message));
  assert.deepEqual(parent.outbox, []);
  assert.equal(parent.pi.state.entries.at(-1).data.phase, "uncertain");
});

test("hc: the child joins the caller's current Intercom pool, as pi-intercom reads it", async () => {
  const pool = (run: string[]) => run.slice(run.indexOf("--") + 1).filter((arg) => arg.includes("PI_INTERCOM_SCOPE_ID"));
  try {
    for (const [value, expected] of [["  work  ", ["PI_INTERCOM_SCOPE_ID", "PI_INTERCOM_SCOPE_ID=work"]], ["   ", ["PI_INTERCOM_SCOPE_ID"]]] as const) {
      process.env.PI_INTERCOM_SCOPE_ID = value; // /intercom-pool sets this in the running parent
      const dir = realpathSync.native(mktmp("hc-pool"));
      const parent = hcParent(dir);
      await parent.launch({ role: "scout", cwd: dir });
      assert.deepEqual(pool(parent.hcCalls().find((call: string[]) => call[0] === "run")), expected, `pool ${JSON.stringify(value)}`);
    }
    process.env.PI_INTERCOM_SCOPE_ID = "work\nother";
    const dir = realpathSync.native(mktmp("hc-pool-bad"));
    const parent = hcParent(dir);
    await assert.rejects(parent.launch({ role: "scout", cwd: dir }), /Intercom pool name has control characters[\s\S]*No Git, terminal or claim was created/);
    assert.ok(!parent.hcCalls().some((call: string[]) => call[0] === "run"));
  } finally {
    delete process.env.PI_INTERCOM_SCOPE_ID;
  }
});

test("hc: an Intercom pool switch during launch stops before spawn, during the roster wait or before the send", async () => {
  const switchTo = (pool: string | undefined) => { if (pool === undefined) delete process.env.PI_INTERCOM_SCOPE_ID; else process.env.PI_INTERCOM_SCOPE_ID = pool; };
  try {
    // During admission: nothing is spawned.
    const admission = hcParent(realpathSync.native(mktmp("hc-pool-admit")));
    const exec = admission.pi.execImpl;
    admission.pi.execImpl = async (cmd: string, args: string[]) => {
      if (args[0] === "ls") switchTo("other");
      return exec(cmd, args);
    };
    await assert.rejects(admission.launch({ role: "scout", cwd: admission.ctx.cwd }), /switched Intercom pool from default to other during the launch\. A child launched here belongs to pool default\. No task was sent/);
    assert.ok(!admission.hcCalls().some((call: string[]) => call[0] === "run"));
    assert.equal(admission.pi.state.entries.at(-1).data.phase, "failed-before-pane");

    // While the roster is read: the spawned child stays, with no task.
    switchTo("work");
    const roster = hcParent(realpathSync.native(mktmp("hc-pool-roster")), "hc-owner", { roster: async (read) => { switchTo(undefined); return read(); } });
    await assert.rejects(roster.launch({ role: "scout", cwd: roster.ctx.cwd }), /switched Intercom pool from work to default during the launch\. A child launched here belongs to pool work\. No task was sent[\s\S]*terminal t2/);
    assert.deepEqual(roster.outbox, []);
    assert.equal(roster.terminals.length, 2);
    assert.equal(roster.pi.state.entries.at(-1).data.phase, "uncertain");

    // During the final identity read, just before the send.
    switchTo(undefined);
    const final = hcParent(realpathSync.native(mktmp("hc-pool-final")));
    const finalExec = final.pi.execImpl;
    let childReads = 0;
    final.pi.execImpl = async (cmd: string, args: string[]) => {
      const result = await finalExec(cmd, args);
      if (args[0] === "get" && args[1] === "t2" && ++childReads === 2) switchTo("late");
      return result;
    };
    await assert.rejects(final.launch({ role: "scout", cwd: final.ctx.cwd }), /switched Intercom pool from default to late/);
    assert.deepEqual(final.outbox, []);
  } finally {
    delete process.env.PI_INTERCOM_SCOPE_ID;
  }
});
