import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { REPO } from "./fixture.ts";

test("Pi's production git install omits development tools and host-provided peers", (t) => {
  const manifest = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as Record<
    "dependencies" | "devDependencies" | "peerDependencies", Record<string, string> | undefined
  >;
  assert.deepEqual(manifest.dependencies ?? {}, {}, "nothing is required: one platform's binary would break the install on the others");

  // Outside the checkout: Node would find the development tools in an ancestor's node_modules.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pawprint-production-deps-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (let d = dir; d !== dirname(d); d = dirname(d)) {
    assert.equal(existsSync(join(dirname(d), "node_modules")), false, `${dirname(d)} has node_modules; the install is not isolated`);
  }
  for (const file of ["package.json", "package-lock.json"]) copyFileSync(join(REPO, file), join(dir, file));
  // PATH: outside the checkout a version-manager shim would pick another Node.
  execFileSync("npm", [
    // Without these npm would install into an enclosing workspace, or globally when the environment says so.
    "install", "--prefix", dir, "--global=false", "--location=project", "--omit=dev", "--legacy-peer-deps", "--offline",
    "--ignore-scripts", "--no-audit", "--no-fund", "--cache", join(dir, "cache"),
  ], { cwd: dir, stdio: "pipe", env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}` } });
  assert.ok(existsSync(join(dir, "node_modules", ".package-lock.json")), "npm installed somewhere else");
  for (const name of Object.keys({ ...manifest.devDependencies, ...manifest.peerDependencies })) {
    assert.equal(existsSync(join(dir, "node_modules", name)), false, `${name} must not be production-installed`);
  }
});
