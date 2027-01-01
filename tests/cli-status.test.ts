import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { logDirectory } from "../src/log-files.ts";

const bin = fileURLToPath(new URL("../bin/pi-context.js", import.meta.url));

test("CLI status shows the saved setup without instruction text or file changes", async t => {
  const home = await mkdtemp(join(tmpdir(), "context-status-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agentDir = join(home, "agent"), state = join(home, "state"), temp = join(home, "tmp");
  await mkdir(agentDir);
  await mkdir(temp);
  const settings = join(agentDir, "context-settings.json");
  // Status never caches compiled files, so each call is slow while the package tests use every core.
  const run = (...args: string[]) => spawnSync(process.execPath, [bin, "status", ...args],
    { cwd: home, timeout: 120_000, encoding: "utf8", env: { HOME: home, PATH: process.env.PATH, TMPDIR: temp,
      XDG_STATE_HOME: state, PI_CODING_AGENT_DIR: agentDir, PI_PACKAGE_DIR: getPackageDir() } });
  const files = async () => Promise.all((await readdir(home, { recursive: true })).sort()
    .map(async name => [name, (await stat(join(home, name))).mtimeMs]));

  const empty = run("--json");
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual([JSON.parse(empty.stdout).presets, JSON.parse(empty.stdout).lastLogged], [[], null]);

  const disabled = [{ source: "section:tools", text: "SECRET excluded", occurrence: 0, count: 1 }];
  const descriptions = [{ name: "read", source: "builtin:read", text: "SECRET description" }];
  await writeFile(settings, JSON.stringify({ version: 1, disabled: [], presets: [
    { name: "Mine", models: ["test/a"], rules: [], agents: "off", disabledExtensions: [], disabled, descriptions, launchExtensions: "providers" },
    { name: "Copy", models: ["test/b"], link: { bundle: "worker", approved: [], overrides: [
      { kind: "launchTools", value: ["read"] },
      { kind: "allowedExtensions", value: ["/local"] }, { kind: "extension", path: "/local", value: true }, { kind: "exclusion", value: true, entry: { ...disabled[0], extra: "SECRET extra" } }] } },
  ] }));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  const log = logDirectory(agentDir);
  if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous;
  const entry = async (folder: string, number: string, text: string, directory = log) => {
    await mkdir(join(directory, folder), { recursive: true });
    await writeFile(join(directory, folder, number + ".json"), text);
  };
  const origin = { model: "test/a", preset: "Mine", mode: "tui" };
  const day = (n: number) => `2026-01-0${n}T00:00:00.000Z`;
  await entry("a".repeat(16), "000001", JSON.stringify({ time: day(5), ...origin, context: { base: "old" } }));
  await entry("a".repeat(16), "000002", JSON.stringify({ time: day(2), ...origin, context: { base: "SECRET", rules: "xyz" } }));
  await entry("b".repeat(16), "000001", JSON.stringify({ time: day(1), ...origin, context: {} }));
  await entry("c".repeat(16), "000001", "SECRET broken");
  await entry("d".repeat(16), "000001", JSON.stringify({ time: "unknown", ...origin, context: { base: [] } }));
  await entry("e".repeat(16), "000001", JSON.stringify({ time: day(5), ...origin, context: false }));

  const before = await files();
  const json = run("--json"), text = run();
  assert.deepEqual(await files(), before);
  for (const { status, stdout, stderr } of [json, text]) {
    assert.deepEqual([status, stderr], [0, ""]);
    assert.doesNotMatch(stdout, /SECRET/);
  }
  const result = JSON.parse(json.stdout);
  assert.deepEqual(result.presets, [
    { name: "Mine", bundle: null, models: ["test/a"], overrides: [{ kind: "agents", value: "off" },
      { kind: "exclusion", source: "section:tools", value: true },
      { kind: "description", name: "read", source: "builtin:read", value: true }, { kind: "launchExtensions", value: "providers" }] },
    { name: "Copy", bundle: "worker", models: ["test/b"], overrides: [{ kind: "launchTools", value: ["read"] },
      { kind: "allowedExtensions", value: ["/local"] }, { kind: "exclusion", source: "section:tools", value: true }] },
  ]);
  assert.ok(result.bundles.some((b: { id: string }) => b.id === "worker"));
  assert.deepEqual(result.lastLogged, { time: day(2), ...origin, characters: 9, tokens: 3 });
  assert.equal(result.warnings.length, 3);
  assert.match(text.stdout, /Copy \(linked to worker\)\n    Models: test\/b\n[^]*Launch tools: read[^]*≈ 3 tokens/);

  // Logs set aside during a move, or not moved yet, also count.
  await entry("a".repeat(16), "000001", JSON.stringify({ time: day(3), ...origin, context: {} }), log + "-1a2b3c4d");
  assert.equal(JSON.parse(run("--json").stdout).lastLogged.time, day(3));
  await entry("a".repeat(16), "000001", JSON.stringify({ time: day(4), ...origin, context: {} }), join(agentDir, "context-log"));
  assert.equal(JSON.parse(run("--json").stdout).lastLogged.time, day(4));

  // Settings stay visible without a readable log, and the log without usable presets.
  await rm(state, { recursive: true });
  await writeFile(state, "");
  const unreadable = run("--json");
  assert.deepEqual([unreadable.status, JSON.parse(unreadable.stdout).presets.length], [0, 2]);
  await writeFile(settings, JSON.stringify({ version: 1, disabled: [], presets: "SECRET" }));
  const invalid = run("--json");
  assert.deepEqual([invalid.status, JSON.parse(invalid.stdout).lastLogged.time], [1, day(4)]);
  assert.doesNotMatch(invalid.stdout, /SECRET/);

  await writeFile(settings, "SECRET broken");
  const broken = run();
  assert.deepEqual([broken.status, broken.stdout], [1, ""]);
  assert.match(broken.stderr, /Invalid JSON in/);
  assert.doesNotMatch(broken.stderr, /SECRET/);
});
