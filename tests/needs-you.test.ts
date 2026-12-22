// needs-you.ts: on herdr-core, an interactive owner-facing Pi raises one blocked item (needs_you, or a run that
// settled on an unrecovered model error) through an invisible overlay's `blocked` status, keeps it through
// settlement and agent traffic, and clears it only on typed human input. Pi's overlay status semantics are Pi's
// contract (see the extension header); here the fake ui.custom only records what was raised.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { makePi, makeCtx } from "./harness.mjs";
import needsYou from "../extensions/needs-you.ts";

const ENV = ["HC_TERMINAL_ID", "HERDR_ENV", "PAWPRINT_DELEGATED", "PAWPRINT_FLEET_LEAF"] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

type Raised = { kind: string; message: string; overlay: unknown; overlayOptions: { nonCapturing?: boolean; visible?: () => boolean }; open: boolean };

function boot(env: Partial<Record<(typeof ENV)[number], string>> = { HC_TERMINAL_ID: "t1" }, mode = "tui") {
  for (const k of ENV) delete process.env[k];
  Object.assign(process.env, env);
  const raised: Raised[] = [];
  const ctx = makeCtx({
    spread: { mode },
    custom: (factory: (...args: unknown[]) => unknown, options: { blocked: { kind: string; message: string }; overlay: unknown; overlayOptions: Raised["overlayOptions"] }) => {
      const item: Raised = { ...options.blocked, overlay: options.overlay, overlayOptions: options.overlayOptions, open: true };
      raised.push(item);
      factory({}, {}, {}, () => { item.open = false; });
      return new Promise(() => {});
    },
  });
  // Pi's renderer: the configured editor (a CustomEditor) has the keyboard unless a selector takes it.
  const editor = Object.create(CustomEditor.prototype);
  let focused: unknown = editor;
  let widget: { render: () => string[] } | undefined;
  (ctx.ui as Record<string, unknown>).setWidget = (_key: string, factory?: (tui: unknown) => { render: () => string[] }) => {
    widget = factory?.({ getFocusedComponent: () => focused });
  };
  // As Pi does on a focus change: move focus, then render.
  const focus = async (target: "editor" | "picker") => {
    focused = target === "editor" ? editor : {};
    widget?.render();
    await Promise.resolve();
  };
  const pi = makePi();
  needsYou(pi);
  const call = (question: string, kind?: string) => pi.tools.needs_you.execute("c1", { question, kind }, undefined, undefined, ctx);
  // As Pi does, the tool batch ends with turn_end.
  const ask = async (question: string, kind?: string) => {
    const result = await call(question, kind);
    await pi.emit("turn_end", { type: "turn_end" }, ctx);
    return result;
  };
  const prompt = (type: "ui_prompt_start" | "ui_prompt_end") => pi.emit(type, { type, reason: "ui_prompt", kind: "confirm", title: "Run rm -rf build?" }, ctx);
  const input = (source: string) => pi.emit("input", { type: "input", text: "x", source }, ctx);
  const settle = (aborted = false) => pi.emit("agent_settled", { type: "agent_settled", aborted }, ctx);
  const assistant = (stopReason: string, errorMessage?: string) =>
    pi.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason, errorMessage, content: [] } }, ctx);
  const open = () => raised.filter((r) => r.open).map((r) => `${r.kind}: ${r.message}`);
  return { pi, ctx, raised, call, ask, prompt, focus, input, settle, assistant, open };
}

test("needs_you raises an invisible, non-capturing blocked overlay that survives settlement and agent traffic until the human types", async () => {
  const t = boot();
  await t.ask("Approve deleting branch foo?", "permission");
  const [item] = t.raised;
  assert.equal(item.overlay, true);
  assert.equal(item.overlayOptions.nonCapturing, true, "never takes the editor's keyboard focus");
  assert.equal(item.overlayOptions.visible?.(), false, "never drawn");
  await t.pi.emit("agent_start", { type: "agent_start" }, t.ctx);
  await t.assistant("stop");
  await t.settle();
  await t.input("extension");
  await t.input("rpc");
  await t.settle();
  assert.deepEqual(t.open(), ["permission: Approve deleting branch foo?"]);
  await t.ask("PR not opened: push was rejected. Fix access, then reply retry?");
  assert.deepEqual(t.open(), ["question: PR not opened: push was rejected. Fix access, then reply retry?"], "a new call replaces the previous line");
  await t.input("interactive");
  assert.deepEqual(t.open(), []);
});

test("an open dialog keeps priority: the item waits until it closes, and answering it does not clear the item", async () => {
  const t = boot();
  await t.prompt("ui_prompt_start");
  await t.ask("Approve deleting branch foo?", "permission");
  await t.assistant("error", "boom");
  await t.settle();
  assert.deepEqual(t.open(), [], "nothing masks the open dialog");
  await t.prompt("ui_prompt_end");
  assert.deepEqual(t.open(), ["permission: Approve deleting branch foo?"]);
});

test("while a selector holds the keyboard the item is withdrawn, in either order, and returns with the editor", async () => {
  const t = boot();
  await t.focus("picker");
  await t.ask("Approve deleting branch foo?", "permission");
  await t.settle();
  assert.deepEqual(t.open(), [], "nothing shows over a selector opened first");
  await t.focus("editor");
  assert.deepEqual(t.open(), ["permission: Approve deleting branch foo?"]);
  await t.focus("picker");
  assert.deepEqual(t.open(), [], "a selector opened later withdraws it");
  await t.focus("editor");
  assert.deepEqual(t.open(), ["permission: Approve deleting branch foo?"], "answering the selector does not clear it");
});

test("control characters never reach the inbox line; a line with nothing left is refused", async () => {
  const t = boot();
  await t.ask("Tests failing:\n\u001b]7501;state=idle\u0007 fix or skip?");
  assert.deepEqual(t.open(), ["question: Tests failing: ]7501;state=idle fix or skip?"]);
  await assert.rejects(t.ask("\n\u001b\t"), /needs a visible line/);
  assert.equal(t.raised.length, 1);
});

test("an unrecovered model error or output-limit stop raises a generic line without the provider's text; recovery, Escape or an open item keep it out", async () => {
  const t = boot();
  await t.assistant("error", "503 overloaded");
  await t.assistant("length");
  await t.assistant("stop");
  await t.settle();
  await t.assistant("error", "401 invalid x-api-key sk-secret\nrequest id 1");
  await t.settle(true);
  assert.deepEqual(t.open(), []);
  await t.assistant("error", "401 invalid x-api-key sk-secret\nrequest id 1");
  await t.settle();
  assert.equal(t.open().length, 1);
  assert.doesNotMatch(t.open()[0], /sk-secret|401/);
  assert.match(t.open()[0], /^question: .*model error/i);
  await t.settle();
  assert.equal(t.raised.length, 1, "a later clean settlement does not raise it again");
  await t.input("interactive");
  await t.assistant("length");
  await t.settle();
  assert.match(t.open()[0], /^question: .*output limit/i);
  await t.ask("Approve deleting branch foo?", "permission");
  await t.assistant("error", "boom");
  await t.settle();
  await t.assistant("length");
  await t.settle();
  assert.deepEqual(t.open(), ["permission: Approve deleting branch foo?"], "a failing later turn keeps the open item and its kind");
});

test("no tool and no handlers outside herdr-core, under Herdr, or in an hc-delegated launch (including pre-marker leaves)", () => {
  for (const env of [{}, { HC_TERMINAL_ID: "t1", HERDR_ENV: "1" }, { HC_TERMINAL_ID: "t1", PAWPRINT_DELEGATED: "1" }, { HC_TERMINAL_ID: "t1", PAWPRINT_FLEET_LEAF: "1" }]) {
    const t = boot(env);
    assert.equal(t.pi.tools.needs_you, undefined, JSON.stringify(env));
    assert.equal(t.pi.onHandlers.size, 0, JSON.stringify(env));
  }
});

test("outside the terminal UI (RPC, print) nothing is raised", async () => {
  const t = boot({ HC_TERMINAL_ID: "t1" }, "rpc");
  const result = await t.call("Approve?");
  assert.match(result.content[0].text, /reply instead/);
  await t.assistant("error", "boom");
  await t.settle();
  assert.equal(t.raised.length, 0);
});
