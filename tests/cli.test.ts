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

const bin = fileURLToPath(new URL("../bin/pi-context.js", import.meta.url));

test("CLI selects saved names or model defaults and fails on invalid requests", async t => {
  const dir = await mkdtemp(join(tmpdir(), "context-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const run = (...args: string[]) => spawnSync(process.execPath, [bin, "launch", ...args],
    { cwd: dir, timeout: 15000, encoding: "utf8", env: { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir,
      PI_PACKAGE_DIR: getPackageDir() } });
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], bundledModels: {
    worker: ["test/worker"], minimal: ["test/model"],
  } }));
  const { presets } = await readCatalog(path, dir);
  for (const [name, expected] of [["worker", "worker"], ["Default", "minimal"]]) {
    const result = run("--preset", name, "--model", "test/model");
    assert.equal(result.status, 0, result.stderr);
    const { args, env } = JSON.parse(result.stdout);
    assert.deepEqual(env, { PI_CONTEXT_PRESET: name, PI_CONTEXT_FINGERPRINT: fingerprint(presets.find(p => p.name === expected)!) });
    assert.equal(args[0], "-e");
    assert.ok(!args.includes("--no-extensions"));
  }
  assert.deepEqual(JSON.parse(run("--preset", "Default", "--model", "test/unassigned").stdout).args, []);
  for (const args of [[], ["--role", "worker"], ["--preset", "Missing"], ["--preset", "Bundled · Worker"]]) {
    assert.notEqual(run(...args).status, 0);
  }
  const unknown = run("--preset", "Bundled · Worker").stderr;
  assert.match(unknown, /Available: Default, minimal, worker\. To use a bundled preset, first copy it/);
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: "broken" }));
  const failed = run("--preset", "worker");
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
  assert.match(failed.stderr, /Invalid presets/);
});

test("CLI help needs no Pi install and succeeds, but a missing or unknown command fails", async t => {
  const dir = await mkdtemp(join(tmpdir(), "context-help-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args],
    { cwd: dir, timeout: 15000, encoding: "utf8", env: { HOME: dir, PATH: "", PI_PACKAGE_DIR: join(dir, "missing") } });
  for (const [args, expected] of [
    [["--help"], /export[^]*launch[^]*package/], [["-h"], /COMMAND --help/],
    [["export", "--help"], /export \[--preset NAME\][^]*--output FILE/],
    [["launch", "--preset", "worker", "--help"], /launch --preset NAME[^]*Copy a bundled preset[^]*--provider-extension/],
    [["package", "-h"], /package --preset NAME[^]*--include FILE/],
  ] as const) {
    const { status, stdout, stderr } = run(...args);
    assert.deepEqual([status, stderr], [0, ""], args.join(" "));
    assert.match(stdout, expected);
  }
  for (const args of [[], ["unknown"], ["unknown", "--help"]]) {
    const { status, stdout, stderr } = run(...args);
    assert.deepEqual([status, stdout], [1, ""], args.join(" "));
    assert.match(stderr, /Usage: pi-context COMMAND/);
  }
});
