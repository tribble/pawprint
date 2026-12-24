// preset.ts: presets.json loading/merge, /preset apply + tool filtering,
// system-prompt injection, cycle ordering, state persistence. UI classes are
// stubbed; fs reads hit scratch dirs via the getAgentDir stub.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAgentDir } from "./stubs/pi-coding-agent.mjs";
import { selectLists } from "./stubs/pi-tui.mjs";
import { makePi, makeCtx } from "./harness.mjs";
import presetExtension from "../extensions/preset.ts";

function writePresets(agentDir: string, cwd: string) {
  writeFileSync(
    join(agentDir, "presets.json"),
    JSON.stringify({
      alpha: { thinkingLevel: "high", tools: ["read", "bogus-tool"], instructions: "ALPHA-INST" },
      beta: { provider: "anthropic", model: "claude-x", instructions: "BETA-INST" },
      merged: { thinkingLevel: "low" },
    }),
  );
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(
    join(cwd, ".pi", "presets.json"),
    JSON.stringify({ merged: { thinkingLevel: "xhigh" } }), // project overrides global
  );
}

async function boot(flag?: string) {
  const agentDir = mkdtempSync(join(tmpdir(), "pawprint-preset-agent-"));
  const cwd = mkdtempSync(join(tmpdir(), "pawprint-preset-cwd-"));
  writePresets(agentDir, cwd);
  setAgentDir(agentDir); // loadPresets reads it at session_start, not import — no cache busting needed
  const pi = makePi();
  pi.flags.preset = flag;
  presetExtension(pi);
  const ctx = makeCtx({ cwd });
  await pi.emit("session_start", {}, ctx);
  return { pi, ctx };
}

test("session_start loads global+project presets; project wins on name clash", async () => {
  const { pi, ctx } = await boot();
  await pi.commands.preset.handler("merged", ctx);
  assert.equal(pi.state.thinkingLevel, "xhigh", "project preset overrode global");
});

test("/preset applies thinking + filters unknown tools, warns, injects instructions", async () => {
  const { pi, ctx } = await boot();
  await pi.commands.preset.handler("alpha", ctx);
  assert.equal(pi.state.thinkingLevel, "high");
  assert.deepEqual(pi.state.activeTools, ["read"], "bogus-tool filtered out");
  assert.ok(
    ctx.notes.some((n: { msg: string; level: string }) => n.level === "warning" && n.msg.includes("Unknown tools: bogus-tool")),
  );
  const out = await pi.onHandlers.get("before_agent_start")[0]({ systemPrompt: "BASE" }, ctx);
  assert.equal(out.systemPrompt, "BASE\n\nALPHA-INST");
});

test("/preset unknown name → error listing available", async () => {
  const { pi, ctx } = await boot();
  await pi.commands.preset.handler("nope", ctx);
  const n = ctx.notes.at(-1);
  assert.equal(n.level, "error");
  assert.ok(n.msg.includes('Unknown preset "nope"') && n.msg.includes("alpha"));
});

test("turn_start persists active preset; none active → no entry", async () => {
  const { pi, ctx } = await boot();
  await pi.emit("turn_start", {}, ctx);
  assert.equal(pi.state.entries.length, 0);
  await pi.commands.preset.handler("beta", ctx);
  await pi.emit("turn_start", {}, ctx);
  assert.deepEqual(pi.state.entries, [{ type: "preset-state", data: { name: "beta" } }]);
});

test("shortcut cycles (none) → alpha → beta → merged → (none), restoring originals", async () => {
  const { pi, ctx } = await boot();
  const cycle = () => pi.shortcuts["ctrl+shift+u"].handler(ctx);
  const origTools = pi.getActiveTools();
  const origLevel = pi.getThinkingLevel();

  await cycle();
  assert.ok(ctx.notes.at(-1).msg.includes('"alpha"'), "first cycle activates alpha (sorted first)");
  assert.equal(pi.state.thinkingLevel, "high");
  await cycle();
  assert.ok(ctx.notes.at(-1).msg.includes('"beta"'));
  await cycle();
  assert.ok(ctx.notes.at(-1).msg.includes('"merged"'));
  await cycle();
  assert.ok(ctx.notes.at(-1).msg.includes("Preset cleared"));
  assert.deepEqual(pi.getActiveTools(), origTools, "originals restored");
  assert.equal(pi.getThinkingLevel(), origLevel);
  const out = await pi.onHandlers.get("before_agent_start")[0]({ systemPrompt: "BASE" }, ctx);
  assert.equal(out, undefined, "no injection after clear");
});

test("--preset flag applies at session_start; unknown flag value warns", async () => {
  const { pi, ctx } = await boot("beta");
  assert.equal(pi.flags["__def:preset"].type, "string", "Pi accepts --preset only when it is registered");
  assert.ok(ctx.notes.some((n: { msg: string; level: string }) => n.msg === 'Preset "beta" activated'));

  const { ctx: ctx2 } = await boot("ghost");
  assert.ok(ctx2.notes.some((n: { msg: string; level: string }) => n.level === "warning" && n.msg.includes('Unknown preset "ghost"')));
});

test("/preset with no args: the picker offers every preset and (none), marks the active one, applies the choice", async () => {
  const { pi, ctx } = await boot();
  // Answers the picker the way a user does: move down, then enter or escape.
  const pick = async (downs: number, key: string) => {
    ctx.ui.custom = (build: (...args: unknown[]) => { handleInput(data: string): void }) =>
      new Promise((done) => {
        const picker = build({ requestRender() {} }, ctx.ui.theme, {}, done);
        for (const k of [...Array(downs).fill("\x1b[B"), key]) picker.handleInput(k);
      });
    await pi.commands.preset.handler("", ctx);
    return selectLists.at(-1).items as { value: string; label: string; description: string }[];
  };
  const offered = await pick(1, "\r");
  assert.deepEqual(offered.map((i) => [i.label, i.description]), [
    ["alpha", 'thinking:high | tools:read,bogus-tool | "ALPHA-INST"'],
    ["beta", 'anthropic/claude-x | "BETA-INST"'],
    ["merged", "thinking:xhigh"],
    ["(none)", "Clear active preset, restore defaults"],
  ]);
  const prompt = async () => (await pi.onHandlers.get("before_agent_start")[0]({ systemPrompt: "B" }, ctx))?.systemPrompt;
  assert.equal(ctx.notes.at(-1).msg, 'Preset "beta" activated');
  assert.equal(await prompt(), "B\n\nBETA-INST");
  const reopened = await pick(0, "\x1b");
  assert.deepEqual(reopened.map((i) => i.label), ["alpha", "beta (active)", "merged", "(none)"]);
  assert.equal(await prompt(), "B\n\nBETA-INST", "escape changes nothing");
  await pick(3, "\r");
  assert.equal(await prompt(), undefined, "(none) clears the preset");
});

test("shipped presets keep needs_you only where it is registered, without warning elsewhere", async () => {
  for (const registered of [true, false]) {
    for (const name of ["plan", "implement"]) {
      setAgentDir(join(import.meta.dirname, "..", "agent"));
      const pi = makePi();
      const all = ["read", "bash", "edit", "write", "grep", "find", "ls", ...(registered ? ["needs_you"] : [])];
      pi.getAllTools = () => all.map((name) => ({ name }));
      presetExtension(pi);
      const ctx = makeCtx({ cwd: mkdtempSync(join(tmpdir(), "pawprint-preset-cwd-")) });
      await pi.emit("session_start", {}, ctx);
      await pi.commands.preset.handler(name, ctx);
      assert.equal(pi.state.activeTools.includes("needs_you"), registered, `${name} registered=${registered}`);
      assert.ok(!ctx.notes.some((n: { level: string }) => n.level === "warning"), `${name}: ${JSON.stringify(ctx.notes)}`);
    }
  }
});
