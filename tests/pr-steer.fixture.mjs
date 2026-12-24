// Actual standalone client/broker and the real pr-steer CLI.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

// `alias` is the caller's short symlink to `dir`; it keeps the broker socket under the Unix socket path limit.
const [dir, alias] = process.argv.slice(2), repo = resolve(import.meta.dirname, ".."), scripts = process.argv[4] || join(repo, "scripts");
const pkg = join(repo, "node_modules/pi-intercom"), require = createRequire(join(pkg, "package.json"));
const env = { PATH: join(dir, "bin") + ":" + dirname(process.execPath) + ":/usr/bin:/bin", HOME: join(dir, "home"), TMPDIR: join(dir, "tmp"), PI_CODING_AGENT_DIR: alias, PI_INTERCOM_HOME: pkg };
for (const path of [env.HOME, env.TMPDIR, join(dir, "bin")]) mkdirSync(path, { recursive: true });
for (const key of Object.keys(process.env)) delete process.env[key]; Object.assign(process.env, env);
const { tsImport } = await import(pathToFileURL(require.resolve("tsx/esm/api")).href);
const { IntercomClient } = await tsImport(pathToFileURL(join(pkg, "broker/client.ts")).href, import.meta.url);
const socket = join(alias, "intercom/broker.sock"); assert.ok(Buffer.byteLength(socket) <= 100);
const broker = spawn(process.execPath, ["--import", require.resolve("tsx/esm"), join(pkg, "broker/broker.ts")], { env, stdio: ["ignore", "pipe", "pipe"] });
const brokerOutput = []; broker.stdout.on("data", data => brokerOutput.push(String(data))); broker.stderr.on("data", data => brokerOutput.push(String(data)));
let brokerExit; broker.on("close", (code, signal) => { brokerExit = { code, signal }; });
const wait = async (condition, label) => { const end = Date.now() + 10000; while (!(await condition())) { if (Date.now() >= end) throw new Error("Timeout: " + label + brokerOutput.join("")); await delay(10); } };
const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000003"];
const ghost = "00000000-0000-4000-8000-000000000099";
const clients = [], received = [[], [], []], commands = [];
const run = (args, extra = {}) => new Promise((resolveRun, reject) => {
  const child = spawn(process.execPath, [join(scripts, "pr-steer"), ...args], { cwd: dir, env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = ""; child.stdout.on("data", data => { stdout += data; }); child.stderr.on("data", data => { stderr += data; }); child.on("error", reject);
  child.on("close", (code, signal) => { const result = { args, pid: child.pid, code, signal, stdout, stderr }; commands.push(result); resolveRun(result); });
});
let failure;
try {
  await wait(() => existsSync(socket) && existsSync(join(dir, "intercom/broker.pid")) && Number(readFileSync(join(dir, "intercom/broker.pid"))) === broker.pid, "broker socket and matching PID"); assert.equal(Number(readFileSync(join(dir, "intercom/broker.pid"))), broker.pid);
  for (let i = 0; i < ids.length; i++) {
    const client = new IntercomClient(); clients.push(client);
    client.on("message", (_from, message) => received[i].push(message));
    await client.connect({ name: i < 2 ? "duplicate" : ghost, cwd: dir, model: "none", pid: process.pid, startedAt: Math.trunc(performance.timeOrigin), lastActivity: Date.now() }, ids[i]);
  }
  // Names, ID prefixes and an ID that is only somebody's name are not addresses: nothing is sent.
  let result;
  for (const to of ["duplicate", ids[0].slice(0, -2), ghost]) { result = await run(["--to", to, "--body", "must not send"]); assert.equal(result.code, 1); assert.match(result.stderr, /no intercom session with id/); }
  for (const [args, error] of [[["--to", ids[0]], /missing --body/], [["--body", "must not send"], /missing --to/], [["--to", ids[0], "--body", "must not send", "--resolve"], /unknown argument: --resolve/]]) { result = await run(args); assert.equal(result.code, 1); assert.match(result.stderr, error); }
  assert.deepEqual(received.map(messages => messages.length), [0, 0, 0]);
  clients[2].updatePresence({ name: "renamed-recipient" });
  await wait(async () => (await clients[0].listSessions()).some(peer => peer.id === ids[2] && peer.name === "renamed-recipient"), "renamed peer");
  for (const [i, body] of [[0, "PR update"], [2, "after rename"]]) {
    result = await run(["--to", ids[i], "--body", body]); assert.equal(result.code, 0, result.stderr); assert.equal(result.signal, null); assert.equal(JSON.parse(result.stdout).ok, true);
    await wait(() => received[i].length === 1, "steer received"); assert.equal(received[i][0].content.text, body);
  }
  assert.deepEqual(received.map(messages => messages.length), [1, 0, 1]);
} catch (error) { failure = error.stack; }
finally {
  const disconnects = await Promise.allSettled(clients.map(client => client.disconnect()));
  if (disconnects.some(result => result.status !== "fulfilled")) failure ||= "client disconnect failed";
  if (!brokerExit) broker.kill("SIGTERM"); await wait(() => brokerExit, "broker closed");
  assert.deepEqual(brokerExit, { code: 0, signal: null }); assert.equal(existsSync(socket), false); assert.equal(existsSync(join(dir, "intercom/broker.pid")), false);
}
if (!failure) {
  let result = await run(["--to", ids[0], "--body", "broker unavailable"]); assert.equal(result.code, 1); assert.match(result.stderr, /could not connect/);
  result = await run(["--to", ids[0], "--body", "no client"], { PI_INTERCOM_HOME: join(dir, "missing") }); assert.equal(result.code, 1); assert.match(result.stderr, /standalone pi-intercom client not found/);
}
console.log(JSON.stringify({ driverPid: process.pid, brokerPid: broker.pid, brokerExit, socket, received: received.map(messages => messages.length), commands, failure }));
if (failure) process.exitCode = 1;
