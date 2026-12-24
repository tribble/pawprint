import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { REPO } from "./fixture.ts";

test("Pi's production git install carries only the agent-browser binaries", () => {
  // npm's own resolution of the package under Pi's git-install flags; development tools and host peers must not appear.
  const tree = execFileSync("npm", ["ls", "--omit=dev", "--legacy-peer-deps", "--package-lock-only", "--json", "--logs-max=0"], { cwd: REPO, encoding: "utf8" });
  const production = Object.keys((JSON.parse(tree) as { dependencies: Record<string, unknown> }).dependencies);
  assert.deepEqual(production.filter((name) => !name.startsWith("@agent-browser/cli-")), []);
});
