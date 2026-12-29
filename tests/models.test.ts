// Model selection contract: models.json composes clean, defines the current
// Opus/Sonnet itself (Pi's bundled catalog lacks them until a catalog refresh),
// and settings and role config name only those. Durable checks
// only: config content, composed by the REAL local Pi SDK
// (ModelRuntime over ModelConfig.load — schema-validating, credential-blind,
// no network) in a clean subprocess, because this suite's loader stubs
// `typebox` and the real parser needs the real one. Nothing here reads git
// HEAD or live state; authPath and modelsStorePath are scratch files in gitignored
// .artifacts (empty stores: no credentials, no refreshed catalog cache).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO, piPackageDir } from "./fixture.ts";

const AGENT = join(REPO, "agent");
const readJson = (rel: string) => JSON.parse(readFileSync(join(AGENT, rel), "utf8"));

const OPUS = "cloudflare-ai-gateway/claude-opus-5-6";
const SONNET = "cloudflare-ai-gateway/claude-sonnet-5-6";

type ComposedModel = {
  id: string;
  provider: string;
  name?: string;
  api?: string;
  baseUrl?: string;
  reasoning?: boolean;
  input?: string[];
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow?: number;
  maxTokens?: number;
  inputLimits?: unknown;
  compat?: Record<string, unknown> & { allowedFallbackModels?: unknown[] };
  levels: string[];
};
type Composed = { configError?: string; models: ComposedModel[] };
function compose(): Composed {
  const script = `
    const base = ${JSON.stringify(pathToFileURL(join(piPackageDir(), "dist/core/")).href)};
    const { ModelRuntime } = await import(base + "model-runtime.js");
    const { getSupportedThinkingLevels } = await import(${JSON.stringify(pathToFileURL(join(REPO, "node_modules/@earendil-works/pi-ai/dist/models.js")).href)});
    const rt = await ModelRuntime.create({
      authPath: ${JSON.stringify(join(REPO, ".artifacts/nonexistent-auth.json"))},
      modelsPath: ${JSON.stringify(join(AGENT, "models.json"))},
      modelsStorePath: ${JSON.stringify(join(REPO, ".artifacts/nonexistent-models-store.json"))},
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const models = rt.getModels().map((m) => ({ ...m, levels: getSupportedThinkingLevels(m) }));
    console.log(JSON.stringify({ configError: rt.getError?.(), models }));
  `;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" }).trim());
}
const composed = compose();

test("models.json: parses and composes clean through pi's real runtime", () => {
  assert.equal(composed.configError, undefined);
  // The pinned 1.1 SDK accepts missing fallback costs; Pi 1.2 requires all four rates.
  const provider = readJson("models.json").providers["cloudflare-ai-gateway"];
  for (const model of [...provider.models, ...Object.values(provider.modelOverrides)] as ComposedModel[]) {
    for (const fallback of model.compat?.allowedFallbackModels ?? []) {
      const { cost } = fallback as { cost?: ComposedModel["cost"] };
      for (const rate of ["input", "output", "cacheRead", "cacheWrite"] as const) {
        assert.equal(typeof cost?.[rate], "number", `fallback cost.${rate} required`);
        assert.ok(Number.isFinite(cost?.[rate]), `fallback cost.${rate} must be finite`);
      }
    }
  }
});

test("models.json: Opus/Sonnet 5.6 compose without a catalog cache on the Anthropic gateway route, 320k cap, full thinking", () => {
  const gateway = composed.models.filter((m) => m.provider === "cloudflare-ai-gateway");
  const route = gateway.find((m) => m.id === "claude-opus-5")?.baseUrl;
  assert.match(route ?? "", /\/anthropic$/, "Anthropic-through-Cloudflare route reference");
  for (const [id, cost] of [
    ["claude-opus-5-6", { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }],
    ["claude-sonnet-5-6", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
  ] as const) {
    const m = gateway.find((g) => g.id === id);
    assert.ok(m, `${id} composed with no catalog cache`);
    assert.equal(m.api, "anthropic-messages", `${id} api`);
    assert.equal(m.baseUrl, route, `${id} same gateway route`);
    assert.equal(m.reasoning, true);
    assert.deepEqual(m.input, ["text", "image"]);
    assert.deepEqual(m.cost, cost);
    assert.equal(m.contextWindow, 320000, `${id} capped like its predecessor`);
    assert.equal(m.maxTokens, 128000);
    assert.deepEqual(m.inputLimits, { images: { resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4718592, jpegQuality: 80 } } }, `${id} catalog image limits kept`);
    assert.deepEqual(m.compat, { sendSessionAffinityHeaders: true, forceAdaptiveThinking: true, supportsTemperature: false, ...(id === "claude-opus-5-6" ? { supportsMidConvoEffort: true } : {}) }, `${id} gateway compat, no fallback`);
    assert.deepEqual(m.levels, ["low", "medium", "high", "xhigh", "max"], `${id} thinking levels: worker high, reviewer xhigh`);
  }
});

test("models.json: retired 5.5 local entries are gone", () => {
  const provider = readJson("models.json").providers["cloudflare-ai-gateway"];
  for (const id of ["claude-opus-5-5", "claude-sonnet-5-5"]) {
    assert.equal(provider.modelOverrides[id], undefined, `${id} override removed`);
    assert.ok(!provider.models.some((m: { id: string }) => m.id === id), `${id} local entry removed`);
  }
});

test("settings.json: scope offers the current Opus/Sonnet and 6.3 Astra, none they replaced", () => {
  const enabled: string[] = readJson("settings.json").enabledModels;
  for (const id of [OPUS, SONNET, "cloudflare-ai-gateway/gpt-6.3-astra"]) assert.ok(enabled.includes(id), `${id} in enabledModels`);
  const retired = enabled.filter((id) => /claude-(opus|sonnet)-/.test(id) && id !== OPUS && id !== SONNET);
  assert.deepEqual(retired, [], "older Opus/Sonnet gone from enabledModels");
  assert.ok(!enabled.includes("cloudflare-ai-gateway/gpt-6.2-astra"), "Astra 6.2 not in enabledModels");
});

test("session-roles.json: every Anthropic Opus/Sonnet role uses the current model", () => {
  const roles = readJson("configs/session-roles.json") as Record<string, { model: string; reviewModels?: Record<string, string> }>;
  const models = Object.values(roles).flatMap((r) => [r.model, ...Object.values(r.reviewModels ?? {})]);
  const anthropic = [...new Set(models.filter((m) => /claude-(opus|sonnet)-/.test(m)))].sort();
  assert.deepEqual(anthropic, [OPUS, SONNET]);
});
