import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { mktmp, REPO } from "./fixture.ts";

test("Pi's production git install omits development tools and host-provided peers", () => {
  const manifest = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as Record<
    "dependencies" | "optionalDependencies" | "devDependencies" | "peerDependencies", Record<string, string> | undefined
  >;
  // Offline, npm skips an optional package it cannot fetch, so the install below cannot show one that does not belong.
  assert.deepEqual(manifest.dependencies ?? {}, {}, "nothing is required: one platform's binary would break the install on the others");
  assert.deepEqual(Object.keys(manifest.optionalDependencies ?? {}).sort(), [
    "@agent-browser/cli-darwin-arm64",
    "@agent-browser/cli-darwin-x64",
    "@agent-browser/cli-linux-arm64-gnu",
    "@agent-browser/cli-linux-x64-gnu",
  ]);

  const dir = mktmp("production-deps");
  for (const file of ["package.json", "package-lock.json"]) copyFileSync(join(REPO, file), join(dir, file));
  execFileSync("npm", [
    "install", "--omit=dev", "--legacy-peer-deps", "--offline",
    "--ignore-scripts", "--no-audit", "--no-fund", "--cache", join(dir, "cache"),
  ], { cwd: dir, stdio: "pipe" });
  for (const name of Object.keys({ ...manifest.devDependencies, ...manifest.peerDependencies })) {
    assert.equal(existsSync(join(dir, "node_modules", name)), false, `${name} must not be production-installed`);
  }
});
