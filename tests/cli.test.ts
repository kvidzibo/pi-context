import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { readCatalog } from "../src/catalog.ts";
import { fingerprint } from "../src/launch.ts";

test("CLI uses role before model, defaults to discovery and fails on invalid settings", async t => {
  const dir = await mkdtemp(join(tmpdir(), "context-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const bin = fileURLToPath(new URL("../bin/pi-context.js", import.meta.url));
  const run = (role: string, ...args: string[]) => spawnSync(process.execPath, [bin, "launch", "--role", role, ...args],
    { cwd: dir, timeout: 15000, encoding: "utf8", env: { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir,
      PI_PACKAGE_DIR: getPackageDir(), PI_CHILD_MODEL: "test/model" } });
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], bundledModels: {
    worker: ["/agent/reviewer"], minimal: ["test/model"],
  } }));
  const { presets } = await readCatalog(path, dir);
  const plan = (role: string, ...args: string[]) => {
    const result = run(role, ...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  for (const [role, key] of [["reviewer", "/agent/reviewer"], ["other", "test/model"]]) {
    const { args, env } = plan(role);
    assert.equal(env.PI_CONTEXT_ROLE, role);
    assert.equal(env.PI_CONTEXT_FINGERPRINT, fingerprint(presets.find(p => p.models.includes(key))!));
    assert.equal(args[0], "-e");
    assert.ok(!args.includes("--no-extensions"));
  }
  assert.deepEqual(plan("other", "--model", "test/unassigned").args, []);
  assert.notEqual(run("../wrong").status, 0);
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: "broken" }));
  const failed = run("reviewer");
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
  assert.match(failed.stderr, /Invalid presets/);
});
