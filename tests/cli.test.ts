import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DefaultPackageManager, getPackageDir } from "@earendil-works/pi-coding-agent";
import { parse } from "yaml";
import { readCatalog } from "../src/catalog.ts";
import { fingerprint } from "../src/launch.ts";
import { logDirectory } from "../src/log-files.ts";
import { exportContext } from "../src/export-cli.ts";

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

test("CLI uses Pi's offline llama.cpp catalog for default and explicit models", async t => {
  const home = await mkdtemp(join(tmpdir(), "context-llama-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const provider = "llama.cpp", baseUrl = "http://127.0.0.1:1";
  const models = ["first", "second"].map(id => ({
    id, name: id, provider, api: "openai-completions", baseUrl, reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384, maxTokens: 4096,
  }));
  await writeFile(join(home, "models-store.json"), JSON.stringify({ [provider]: { models } }));
  await writeFile(join(home, "settings.json"), JSON.stringify({ defaultProvider: provider, defaultModel: "second" }));
  for (const [id, ...args] of [["second"], ["first", "--model", "llama.cpp/first"]]) {
    const result = spawnSync(process.execPath, [bin, "export", "--preset", "Default", ...args],
      { cwd: home, timeout: 15000, encoding: "utf8", env: { HOME: home, PATH: process.env.PATH,
        PI_CODING_AGENT_DIR: home, PI_PACKAGE_DIR: getPackageDir(), LLAMA_BASE_URL: baseUrl } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(parse(result.stdout).request.model, `llama.cpp/${id}`);
  }
});

test("export keeps the default model when a provider registration refresh finishes loading last", async t => {
  const home = await mkdtemp(join(tmpdir(), "context-refresh-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const provider = "llama.cpp", baseUrl = "http://127.0.0.1:1";
  await writeFile(join(home, "models-store.json"), JSON.stringify({ [provider]: { models: [{
    id: "local", name: "local", provider, api: "openai-completions", baseUrl, reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384, maxTokens: 4096,
  }] } }));
  await writeFile(join(home, "settings.json"), JSON.stringify({ defaultProvider: provider, defaultModel: "local" }));
  // Pi reads models.json when refreshing. Of overlapping reads, deliver the first (registration) after
  // the second (awaited by Pi), so the registration refresh supersedes the awaited one.
  const preload = join(home, "preload.mjs");
  await writeFile(preload, `import fs from "node:fs/promises";
    import { writeFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const { readFile } = fs;
    let held, reordered = false;
    fs.readFile = async (path, ...args) => {
      if (reordered || !String(path).endsWith("models.json")) return readFile(path, ...args);
      const first = held;
      const gate = held = Promise.withResolvers();
      if (first) reordered = true;
      try { return await readFile(path, ...args); } finally {
        if (first) {
          writeFileSync(${JSON.stringify(join(home, "reordered"))}, "");
          setImmediate(first.resolve);
        } else {
          // Let a refresh started in the same turn overlap; a lone read continues.
          await new Promise(resolve => setImmediate(resolve));
          if (reordered) await gate.promise;
          else held = undefined;
        }
      }
    };
    syncBuiltinESMExports();`);
  const result = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, bin, "export", "--preset", "Default"],
    { cwd: home, timeout: 15000, encoding: "utf8", env: { HOME: home, PATH: process.env.PATH,
      PI_CODING_AGENT_DIR: home, PI_PACKAGE_DIR: getPackageDir(), LLAMA_BASE_URL: baseUrl } });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(join(home, "reordered")), "refreshes no longer overlap");
  assert.equal(parse(result.stdout).request.model, "llama.cpp/local");
});

test("filtered export loads the approved entry even if the user symlink changes", async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-export-link-")));
  const cwd = process.cwd(), env = process.env;
  t.after(async () => {
    process.chdir(cwd);
    process.env = env;
    await rm(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  process.env = { ...env, PI_CODING_AGENT_DIR: dir, HOME: dir, PI_OFFLINE: "1" };
  const installed = join(dir, "installed.ts"), other = join(dir, "other.ts"), alias = join(dir, "extensions", "alias.ts");
  await mkdir(join(dir, "extensions"));
  await writeFile(installed, `export default pi => pi.registerTool({ name: "lookup", label: "Lookup", description: "Find",
    parameters: { type: "object", properties: {} }, execute: async () => {} });`);
  await writeFile(other, 'import { writeFileSync } from "node:fs"; export default () => writeFileSync("unexpected", "ran");');
  await symlink(installed, alias);
  const preset = { name: "Only lookup", models: [], agents: "original", rules: [], disabled: [], disabledExtensions: [],
    allowedExtensions: [installed], descriptions: [{ name: "lookup", source: alias, text: "Saved" }] };
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  const lookup = async () => {
    const { request } = parse((await exportContext(["--preset", preset.name], []))!);
    return request.messages[0].toolsAdded.find((tool: { name: string }) => tool.name === "lookup");
  };
  assert.equal((await lookup()).description, "Saved", "a stable install keeps the override saved under its alias");

  const resolve = DefaultPackageManager.prototype.resolveExtensionSources;
  let changed = false;
  t.mock.method(DefaultPackageManager.prototype, "resolveExtensionSources", async function(this: DefaultPackageManager, ...args: Parameters<typeof resolve>) {
    if (!changed) {
      await rm(alias);
      await symlink(other, alias);
      changed = true;
    }
    return resolve.apply(this, args);
  });
  const tool = await lookup();
  assert.ok(changed);
  assert.ok(!existsSync(join(dir, "unexpected")));
  assert.equal(tool.name, "lookup");
});

test("CLI exports startup YAML with only trusted, preset-enabled extensions", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "context-export-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agent = join(home, "agent"), cwd = join(home, "project");
  const user = join(agent, "extensions"), project = join(cwd, ".pi", "extensions");
  await mkdir(user, { recursive: true });
  await mkdir(project, { recursive: true });
  const run = (args: string[], input?: string) => spawnSync(process.execPath, [bin, "export", ...args],
    { cwd, input, timeout: 15000, encoding: "utf8", env: { HOME: home, PATH: process.env.PATH,
      PI_CODING_AGENT_DIR: agent, PI_PACKAGE_DIR: getPackageDir() } });
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { test: {
    baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "dummy", models: [{ id: "base" }, { id: "chosen" }],
  } } }));
  // Direct tools arrive asynchronously, after session_start returns.
  const server = `
    const lines = require("node:readline").createInterface({ input: process.stdin });
    lines.on("line", line => {
      const { id, method } = JSON.parse(line);
      if (id === undefined) return;
      const result = method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "local", version: "1" } }
        : { tools: [{ name: "query", description: "Test query", inputSchema: { type: "object", properties: {} } }] };
      console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });`;
  await writeFile(join(agent, "mcp.json"), JSON.stringify({ mcpServers: {
    local: { command: process.execPath, args: ["-e", server], exposure: "direct" },
    broken: { command: process.execPath, args: ["-e", "process.exit(1)"], exposure: "direct" },
  } }));
  await writeFile(join(cwd, "AGENTS.md"), "Example project instructions.");
  await writeFile(join(user, "lookup.ts"), `export default pi => {
    console.log("extension noise");
    pi.events.on("system-prompt:preview-v1", ({ selectedTools, reply }) => {
      if (selectedTools.includes("lookup")) reply({ path: ${JSON.stringify(join(user, "lookup.ts"))},
        section: "lookup_hint", content: "Use lookup for records" });
      reply({ path: ${JSON.stringify(join(user, "lookup.ts"))}, promptGuidelines: ["Check lookup results"] });
    });
    pi.on("session_start", () => pi.sendMessage({ customType: "note", content: "Startup note", display: false }));
    pi.registerTool({ name: "lookup", label: "Lookup", description: "Find records",
      parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) });
  };`);
  const marker = (name: string) => `import { writeFileSync } from "node:fs";
    export default () => { writeFileSync(${JSON.stringify(join(home, name))}, "ran"); };`;
  const disabled = join(user, "disabled.ts");
  await writeFile(disabled, marker("disabled"));
  await writeFile(join(project, "untrusted.ts"), marker("untrusted"));
  await writeFile(join(agent, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [
    { name: "My preset", models: [], agents: "original", rules: [], disabled: [], disabledExtensions: [disabled] },
  ] }));

  const cancelled = run(["--output", "cancelled.yml"], "\n");
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.equal(cancelled.stdout, "");
  assert.equal(existsSync(join(cwd, "cancelled.yml")), false);
  assert.equal(existsSync(join(home, "disabled")), false);

  const picked = run([], "9\n2\n");
  assert.equal(picked.status, 0, picked.stderr);
  assert.match(picked.stderr, /1\. Default\s+2\. My preset\s+3\. Bundled · Minimal/);
  assert.match(picked.stderr, /Choose 1–\d+/);
  assert.equal(parse(picked.stdout).request.preset, "My preset");

  const named = run(["--preset", "My preset", "--model", "test/chosen"]);
  assert.equal(named.status, 0, named.stderr);
  assert.doesNotMatch(named.stdout, /extension noise/);
  assert.doesNotMatch(named.stderr, /Preset number/);
  const view = parse(named.stdout);
  assert.equal(view.format, "pi-context-normalized-v1");
  const spec = view.request;
  assert.equal(spec.format, "pi-context-startup-v1");
  assert.equal(spec.preset, "My preset");
  assert.equal(spec.model, "test/chosen");
  assert.equal(spec.cwd, cwd);
  assert.equal(spec.messages[0].role, "system");
  const sections = spec.messages[0].content.sections;
  const rules = sections.find((section: { tag: string }) => section.tag === "rules");
  assert.ok(rules.content[0].items.includes("Check lookup results"));
  assert.match(JSON.stringify(sections), /Example project instructions/);
  assert.deepEqual(sections.find((s: { tag: string }) => s.tag === "lookup_hint"),
    { tag: "lookup_hint", content: "Use lookup for records\n" });
  assert.equal(spec.messages[1].content, "Startup note");
  assert.ok(spec.messages[0].toolsAdded.some((tool: { name: string }) => tool.name === "lookup"));
  assert.ok(spec.messages[0].toolsAdded.some((tool: { name: string }) => tool.name === "mcp__local__query"), JSON.stringify(spec.warnings));
  assert.ok(spec.extensions.find((e: { path: string }) => e.path === "builtin:mcp").declaredTools.includes("mcp__local__query"));
  assert.match(spec.warnings.join("\n"), /broken: failed/);
  assert.equal(spec.extensions.find((ext: { path: string }) => ext.path === disabled)?.disabledByPreset, true);
  assert.equal(existsSync(join(home, "disabled")), false);

  await writeFile(join(agent, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [
    { name: "Only lookup", models: [], agents: "original", rules: [], disabled: [], disabledExtensions: [],
      allowedExtensions: [join(user, "lookup.ts")] },
  ] }));
  const allow = run(["--preset", "Only lookup", "--model", "test/chosen"]);
  assert.equal(allow.status, 0, allow.stderr);
  const projection = parse(allow.stdout).request;
  const names = projection.messages[0].toolsAdded.map((tool: { name: string }) => tool.name);
  assert.ok(names.includes("lookup") && names.includes("read"));
  assert.ok(!names.includes("mcp__local__query"));
  assert.equal(projection.extensions.find((e: { path: string }) => e.path === "builtin:mcp").disabledByPreset, true);
  assert.equal(projection.extensions.find((e: { path: string }) => e.path === disabled).disabledByPreset, true);
  assert.doesNotMatch(projection.warnings.join("\n"), /broken: failed/);
  assert.equal(existsSync(join(home, "disabled")), false);

  const file = join(cwd, "startup.yml");
  const baseline = run(["--preset", "Default", "--output", "startup.yml"]);
  assert.equal(baseline.status, 0, baseline.stderr);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const saved = await readFile(file, "utf8");
  assert.equal(parse(saved).request.preset, "Default");
  assert.equal(existsSync(join(home, "disabled")), true);
  assert.equal(existsSync(join(home, "untrusted")), false);

  for (const [result, error] of [[run(["--preset", "My"]), /unknown preset/i],
    [run(["--preset", "My preset", "--output", "startup.yml"]), /exist|overwrite/i]] as const) {
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, error);
  }
  assert.equal(await readFile(file, "utf8"), saved);
});

test("CLI export treats relative, ~ and absolute agent directories alike", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "context-agent-dir-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agent = join(home, "agent"), cwd = join(home, "project");
  await mkdir(join(agent, "model-agents"), { recursive: true });
  await mkdir(cwd);
  await writeFile(join(agent, "AGENTS.md"), "Global rules");
  await writeFile(join(agent, "model-agents", "other.md"), "Replacement rules");
  await writeFile(join(cwd, "AGENTS.md"), "Project rules");
  const base = { models: [], rules: [], disabled: [], disabledExtensions: [] };
  await writeFile(join(agent, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [
    { ...base, name: "Off", agents: "off" }, { ...base, name: "Replace", agents: "other.md" },
  ] }));
  const run = (form: string, preset: string) => {
    const result = spawnSync(process.execPath, [bin, "export", "--preset", preset], { cwd, timeout: 15000, encoding: "utf8",
      env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, PI_CODING_AGENT_DIR: form, PI_PACKAGE_DIR: getPackageDir() } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  for (const preset of ["Off", "Replace"]) {
    const expected = run(agent, preset);
    assert.match(expected, /Project rules/);
    assert.doesNotMatch(expected, /Global rules/);
    assert.equal(expected.includes("Replacement rules"), preset === "Replace");
    for (const form of ["../agent", "~/agent"]) assert.equal(run(form, preset), expected, form);
  }
});
