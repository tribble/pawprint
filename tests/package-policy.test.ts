import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO } from "./fixture.ts";

test("pi-answer source config sets hintModels to an empty list", () => {
  const config = JSON.parse(readFileSync(join(REPO, "agent/configs/answer.json"), "utf8")) as { hintModels?: unknown };
  assert.deepEqual(config.hintModels, []);
});

// The kit's newer copy of this prompt drops the public non-fork limit, so the kit pin
// selects none of its prompts and personal config ships the 14526a5 copy byte for byte.
test("pi-fitch-kit selects only its two extensions and theme; /github-open-issues-prs is the managed 14526a5 copy", () => {
  const settings = JSON.parse(readFileSync(join(REPO, "agent/settings.json"), "utf8")) as {
    packages: Array<string | Record<string, unknown>>;
  };
  const kit = settings.packages.find(
    (entry) => typeof entry !== "string" && String(entry.source).startsWith("git:github.com/fitchmultz/pi-fitch-kit@"),
  );
  assert.deepEqual(kit, {
    source: "git:github.com/fitchmultz/pi-fitch-kit@39bcbfc96340e4f55143ab9fa30662d9cf55ef7f",
    extensions: ["extensions/anthropic-image-guard.ts", "extensions/session-name.ts"],
    prompts: [],
    themes: ["themes/calm.json"],
  });

  const prompt = readFileSync(join(REPO, "agent/prompts/github-open-issues-prs.md"));
  assert.equal(createHash("sha256").update(prompt).digest("hex"), "184960293e9c08da8622d16acb638e24e5d9b5b24e3d5f7ad5e58bfd48a5ee65");
  assert.equal(
    createHash("sha1").update(`blob ${prompt.length}\0`).update(prompt).digest("hex"),
    "282edc278a9ef6e48dc220de651002a593f9002b",
  );
  assert.deepEqual(readdirSync(join(REPO, "agent/prompts")).filter((name) => name.endsWith(".md")), ["github-open-issues-prs.md"]);
  assert.equal(readdirSync(join(REPO, "prompts")).includes("github-open-issues-prs.md"), false);

  const notice = readFileSync(join(REPO, "agent/prompts/github-open-issues-prs.LICENSE"), "utf8");
  assert.ok(notice.startsWith("github-open-issues-prs.md in this directory is an unmodified copy of\n"));
  assert.ok(notice.includes("https://github.com/fitchmultz/pi-fitch-kit/blob/14526a5e01fbe01d4f9bb3f9b81ef0e81d29b7d9/prompts/audit/github-open-issues-prs.md\n(git blob 282edc278a9ef6e48dc220de651002a593f9002b)"));
  assert.ok(notice.includes("\n\nMIT License\n\nCopyright (c) 2026 Mitch Fultz\n\nPermission is hereby granted, free of charge,"));
  assert.ok(notice.includes("The above copyright notice and this permission notice shall be included in all\ncopies or substantial portions of the Software."));
  assert.ok(notice.endsWith("OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE\nSOFTWARE.\n"));

  const manifest = JSON.parse(readFileSync(join(REPO, "manifest.json"), "utf8")) as { files: string[] };
  assert.ok(manifest.files.includes("prompts/github-open-issues-prs.md"));
  assert.ok(manifest.files.includes("prompts/github-open-issues-prs.LICENSE"));
});
