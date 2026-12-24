// native-mcp.test.ts — the native MCP contract (pi's built-in MCP).
// Durable desired-state checks only: nothing here
// reads git HEAD, so the suite stays green once this branch becomes HEAD.
// agent/mcp.json: all 12 servers with exact URLs, validated by the REAL
// local Pi SDK parser (validateMcpServerConfig — no connections, no
// header-command execution), Slack's clientId + exact callbackUrl and its
// public direct-tool selection, horizon/alto publishing endpoint +
// codemode exposure only (owner decision: no internal tool inventories in
// tracked files), GitHub's auth as the documented whole-value command header,
// Greptile as native OAuth with hidden default exposure and three read tools.
// settings.json: codemode additive. agent/mcp-auth.json
// stays default-deny ignored; cloak.json masks every persisted native secret
// field — fake strings only, through the REAL local pi-cloak.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO, git, mktmp, piPackageDir } from "./fixture.ts";

const AGENT = join(REPO, "agent");
const readJson = (rel: string) => JSON.parse(readFileSync(join(AGENT, rel), "utf8"));

// The real parser from the local development SDK. It validates only —
// it never connects or runs `!command` header values, and neither do we.
type NativeParser = {
  validateMcpServerConfig: (name: string, raw: unknown) => unknown; // config copy, or error string
  mcpNamespace: (server: string) => string;
  getMcpToolExposure: (config: unknown, toolName: string) => string;
};
const parser = (await import(pathToFileURL(join(piPackageDir(), "dist/core/mcp-servers.js")).href)) as NativeParser;

const SERVERS: Record<string, string> = {
  "slack-workos": "https://mcp.slack.com/mcp",
  github: "https://api.githubcopilot.com/mcp",
  notion: "https://mcp.notion.com/mcp",
  linear: "https://mcp.linear.app/mcp",
  granola: "https://mcp.granola.ai/mcp",
  "cloudflare-docs": "https://docs.mcp.cloudflare.com/mcp",
  "cloudflare-ai-gateway": "https://ai-gateway.mcp.cloudflare.com/mcp",
  "cloudflare-observability": "https://observability.mcp.cloudflare.com/mcp",
  datadog: "https://mcp.datadoghq.com/api/unstable/mcp-server/mcp",
  horizon: "https://horizon.workos.tools/mcp",
  alto: "https://mcp.workos.cloud/mcp",
  greptile: "https://api.greptile.com/mcp",
};

const SLACK_DIRECT_TOOLS = [
  "slack_send_message",
  "slack_add_reaction",
  "slack_search_public",
  "slack_search_channels",
  "slack_search_users",
  "slack_read_channel",
  "slack_read_thread",
  "slack_read_user_profile",
  "slack_list_channel_members",
  "slack_read_file",
  "slack_search_emojis",
  "slack_get_reactions",
];

test("agent/mcp.json: exactly the 12 servers with exact URLs, each accepted by the local native parser", () => {
  const servers = readJson("mcp.json").mcpServers;
  assert.deepEqual(Object.keys(servers).sort(), Object.keys(SERVERS).sort());
  for (const [name, url] of Object.entries(SERVERS)) {
    assert.equal(servers[name].url, url, `${name} url`);
    const result = parser.validateMcpServerConfig(name, servers[name]);
    assert.ok(typeof result !== "string", `${name}: ${result}`);
    assert.equal(servers[name].exposure, name === "greptile" ? "hidden" : "codemode", `${name} exposure`);
    const toolExposure = (servers[name] as { toolExposure?: Record<string, unknown> }).toolExposure;
    if (toolExposure) assert.ok(!("*" in toolExposure), `${name}: no wildcard direct exposure`);
  }
  // Names that differ only in - and _ share a namespace and would be rejected.
  const namespaces = Object.keys(servers).map((n) => parser.mcpNamespace(n));
  assert.equal(new Set(namespaces).size, namespaces.length, "namespace clash");
});

test("no legacy fields anywhere: auth/bearerToken/directTools/redirectUri gone", () => {
  const servers = readJson("mcp.json").mcpServers;
  for (const [name, cfg] of Object.entries(servers)) {
    for (const field of ["auth", "bearerToken", "directTools"]) {
      assert.ok(!(field in (cfg as object)), `${name}.${field} is legacy`);
    }
    const oauth = (cfg as { oauth?: Record<string, unknown> }).oauth;
    if (oauth) assert.ok(!("redirectUri" in oauth), `${name}.oauth.redirectUri is now callbackUrl`);
  }
});

test("slack-workos: clientId and exact callbackUrl; the direct-tool selection", () => {
  const slack = readJson("mcp.json").mcpServers["slack-workos"];
  assert.equal(slack.oauth.clientId, "1601185624273.8899143856786");
  assert.equal(slack.oauth.callbackUrl, "http://localhost:3118/callback");
  assert.deepEqual(Object.keys(slack.toolExposure).sort(), [...SLACK_DIRECT_TOOLS].sort());
  assert.ok(Object.values(slack.toolExposure).every((v) => v === "direct"));
});

test("horizon/alto: codemode exposure only — no toolExposure, no published internal tool inventory", () => {
  const servers = readJson("mcp.json").mcpServers;
  for (const name of ["horizon", "alto"]) {
    assert.equal(servers[name].exposure, "codemode", name);
    assert.ok(!("toolExposure" in servers[name]), `${name} must not publish a direct-tool inventory`);
  }
});

test("github: Authorization is the documented whole-value command header (never executed here)", () => {
  const github = readJson("mcp.json").mcpServers.github;
  assert.deepEqual(github.headers, { Authorization: "!echo Bearer $(gh auth token)" });
});

test("greptile: native OAuth only, hidden by default, exactly three read tools in codemode", () => {
  const greptile = readJson("mcp.json").mcpServers.greptile;
  // No headers/auth/oauth: Pi's native browser sign-in applies, and no credential lives here.
  assert.deepEqual(Object.keys(greptile).sort(), ["exposure", "toolExposure", "url"]);
  assert.deepEqual(greptile.toolExposure, {
    get_me: "codemode",
    list_code_reviews: "codemode",
    get_code_review: "codemode",
  });
  const parsed = parser.validateMcpServerConfig("greptile", greptile);
  assert.ok(typeof parsed !== "string", `greptile: ${parsed}`);
  for (const tool of ["get_me", "list_code_reviews", "get_code_review"]) {
    assert.equal(parser.getMcpToolExposure(parsed, tool), "codemode", tool);
  }
  assert.equal(parser.getMcpToolExposure(parsed, "trigger_code_review"), "hidden");
});

test("settings.json: defaultTools additively enables codemode and filesystem tools", () => {
  assert.deepEqual(readJson("settings.json").defaultTools, ["+codemode", "+grep", "+find", "+ls"]);
});

test("gitignore policy: agent/mcp-auth.json stays ignored; agent/mcp.json is trackable", () => {
  const repo = mktmp("ignore");
  git(repo, "init", "-q");
  copyFileSync(join(REPO, ".gitignore"), join(repo, ".gitignore"));
  // Exit 0 is ignored, 1 is not ignored; anything else is a Git error, not an answer.
  const ignored = (rel: string) => {
    const r = spawnSync("git", ["-C", repo, "-c", "core.excludesFile=/dev/null", "check-ignore", "--no-index", "-q", rel], { encoding: "utf8" });
    assert.ok(r.status === 0 || r.status === 1, `git check-ignore ${rel}: exit ${r.status} ${r.stderr}`);
    return r.status === 0;
  };
  assert.equal(ignored("agent/mcp-auth.json"), true, "native token file must stay default-deny ignored");
  assert.equal(ignored("agent/mcp.json"), false, "native config must be trackable");
});

test("cloak.json: the REAL local pi-cloak masks fake native OAuth secrets in mcp-auth.json", async () => {
  type CloakModule = {
    loadState: (configPath: string) => unknown;
    cloakText: (text: string, path: string, cwd: string, state: unknown) => string;
  };
  // dist/index.js: node refuses type-stripping for .ts under node_modules.
  const cloakPath = join(REPO, "node_modules/@nicknisi/pi-cloak/dist/index.js");
  const cloak = (await import(pathToFileURL(cloakPath).href)) as CloakModule;
  const state = cloak.loadState(join(AGENT, "cloak.json"));

  // Shape mirrors what installed pi-mcp persists per server URL
  // (oauth/provider.js: tokens, clientInformation incl. registration_access_token, codeVerifier).
  const fake = JSON.stringify(
    {
      "https://example.invalid/mcp": {
        tokens: {
          access_token: "SENTINEL-FAKE-access-9f8d",
          refresh_token: "SENTINEL-FAKE-refresh-2b7a",
          id_token: "SENTINEL-FAKE-id-41c2",
          token_type: "Bearer",
        },
        clientInformation: {
          client_id: "public-client-id",
          client_secret: "SENTINEL-FAKE-secret-77aa",
          registration_access_token: "SENTINEL-FAKE-registration-5e21",
        },
        codeVerifier: "SENTINEL-FAKE-pkce-3c9d",
      },
    },
    null,
    2,
  );
  const out = cloak.cloakText(fake, join(homedir(), ".pi/agent/mcp-auth.json"), REPO, state);
  assert.ok(!out.includes("SENTINEL-FAKE"), `secrets must be masked:\n${out}`);
  for (const key of ["access_token", "refresh_token", "id_token", "client_secret", "registration_access_token", "codeVerifier"]) {
    assert.ok(out.includes(`"${key}"`), `key ${key} stays readable`);
  }
  assert.ok(out.includes("public-client-id"), "client_id is public and stays readable");

  // A value containing an escaped quote must be masked through its closing quote.
  const escaped = '{"https://example.invalid/mcp":{"clientInformation":{"client_secret":"prefix\\"SENTINEL-FAKE-escaped-tail"}}}';
  const outEscaped = cloak.cloakText(escaped, join(homedir(), ".pi/agent/mcp-auth.json"), REPO, state);
  assert.ok(!outEscaped.includes("SENTINEL-FAKE"), `escaped value must be fully masked:\n${outEscaped}`);
});
