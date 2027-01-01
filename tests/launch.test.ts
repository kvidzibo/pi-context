import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createEventBus, getPackageDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadBundles } from "../src/bundles.ts";
import { bundledTexts } from "../src/instructions.ts";
import { customize } from "../src/links.ts";
import { fingerprint, launchPlan, registerLauncher } from "../src/launch.ts";
import { defaultPreset } from "../src/preferences.ts";

test("named event launch never falls back for an invalid name", async () => {
  const parent = { ...defaultPreset(), name: "Parent", models: ["fixture/model"] };
  const other = { ...defaultPreset(), name: "Build helper", tags: ["example"] };
  const events = createEventBus();
  registerLauncher({ events, getCommands: () => [] } as unknown as ExtensionAPI, "/agent", async () => [parent, other], () => parent);
  function request<T>(channel: string, data = {}) {
    let result: Promise<T> | undefined;
    events.emit("pi-context:" + channel, { ...data, reply: (p: Promise<T>) => { result = p; } });
    assert.ok(result);
    return result;
  }
  const launch = (preset?: string, model = "fixture/model") =>
    request<Awaited<ReturnType<typeof launchPlan>>>("launch-v2", { preset, model, cwd: "/tmp" });
  assert.deepEqual(await request("presets-v1"), ["Default", "Parent", "Build helper"]);
  const selected = await launch(other.name);
  assert.equal(selected?.fingerprint, fingerprint(other));
  assert.deepEqual(selected?.tags, ["example"]);
  assert.equal((await launch("Default"))?.fingerprint, fingerprint(parent));
  assert.equal(await launch("Default", "fixture/other"), undefined);
  for (const invalid of [undefined, "", "build helper", "deleted"]) await assert.rejects(launch(invalid), /preset/);
  let active;
  events.emit("pi-context:active-v1", { reply: (id: string) => { active = id; } });
  assert.equal(active, fingerprint(parent));
});

test("Reviewer defaults to pi-context only and never elevates provider paths", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-isolation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const self = join(dir, "extensions", "context.ts");
  const provider = join(dir, "extensions", "provider.ts");
  const local = join(dir, ".pi", "extensions", "project.ts");
  await mkdir(join(dir, "extensions"));
  await mkdir(join(dir, ".pi", "extensions"), { recursive: true });
  for (const file of [self, provider, local]) await writeFile(file, "export default () => {};");
  const base = loadBundles(dir, []).find(b => b.id === "reviewer")!.preset;
  const reviewer = customize(base, "reviewer", "Local reviewer");
  reviewer.models = ["fixture/review"];
  const context = await realpath(self);
  const request = { preset: reviewer.name, model: "fixture/review", cwd: dir };
  const plan = (...providerExtensions: string[]) => launchPlan({ ...request, providerExtensions }, dir, [reviewer], path => path === context);
  assert.deepEqual((await plan())!.extensions, [self]);
  const selected = (await plan("fixture=" + provider))!;
  assert.equal(selected.launchExtensions, "providers");
  assert.deepEqual(selected.tags, reviewer.tags);
  assert.deepEqual(selected.ruleIds, reviewer.bundledRules);
  assert.ok(selected.extensions!.includes(provider));
  const bullets = bundledTexts(reviewer.bundledRules!).map(text => "- " + text).join("\n");
  reviewer.disabled = [{ source: "section:model_rules", text: "<model_rules>\n" + bullets + "\n</model_rules>", occurrence: 0, count: 1 }];
  assert.deepEqual((await plan())!.ruleIds, []);
  reviewer.disabled = [];
  request.model = "llama.cpp/local";
  assert.deepEqual((await plan())!.extensions!.sort(), [self, "builtin:llama.cpp"].sort());
  request.model = "fixture/review";
  await assert.rejects(plan("fixture=relative.ts"), /absolute/);
  await assert.rejects(plan("fixture=" + local), /not enabled/);
  reviewer.disabledExtensions = [await realpath(provider)];
  await assert.rejects(plan("fixture=" + provider), /excluded/);
  reviewer.disabledExtensions = [];
  reviewer.allowedExtensions = [];
  await assert.rejects(plan("fixture=" + provider), /excluded/);
  reviewer.allowedExtensions = [await realpath(provider), "builtin:codemode"];
  assert.deepEqual((await plan("fixture=" + provider))!.extensions!.sort(), [self, provider].sort());
  delete reviewer.allowedExtensions;
  await writeFile(join(dir, "settings.json"), JSON.stringify({ extensions: ["-extensions/provider.ts"] }));
  await assert.rejects(plan("fixture=" + provider), /not enabled/);
  request.preset = "Default";
  reviewer.models = [];
  await assert.rejects(plan("fixture=" + provider), /provider-only preset/);
});

test("allowlists select enabled user identities, not new, moved or project extensions", async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-allowlist-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const user = join(dir, "extensions"), project = join(dir, ".pi", "extensions");
  await mkdir(user);
  await mkdir(project, { recursive: true });
  const self = join(user, "self.ts"), keep = join(user, "keep.ts"), off = join(user, "off.ts");
  const local = join(project, "local.ts");
  const settings = JSON.stringify({ extensions: ["-extensions/off.ts", "-builtin:mcp"] });
  await writeFile(join(dir, "settings.json"), settings);
  for (const path of [self, keep, off, local]) await writeFile(path, "export default () => {};");
  const preset = { ...defaultPreset(), name: "Allowlist", models: ["demo/model"], allowedExtensions: [] as string[] };
  const plan = () => launchPlan({ cwd: dir, preset: "Default", model: "demo/model" }, dir, [preset], p => p === self);
  const empty = await plan();
  assert.deepEqual(empty!.extensions, [self]);
  preset.allowedExtensions = [keep, off, local, "builtin:mcp", "builtin:codemode"];
  const next = await plan();
  assert.notEqual(next!.fingerprint, empty!.fingerprint);
  assert.deepEqual(next!.extensions!.sort(), [self, keep, "builtin:codemode"].sort());
  const added = join(user, "new.ts");
  await writeFile(added, "export default () => {};");
  assert.deepEqual((await plan())!.extensions!.sort(), next!.extensions);
  await rm(keep);
  await symlink(added, keep);
  assert.deepEqual((await plan())!.extensions!.sort(), [self, "builtin:codemode"].sort());
  assert.equal(await readFile(join(dir, "settings.json"), "utf8"), settings);
});

test("filtered Pi startup runs only enabled user factories, before the first input", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-launch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agent = join(dir, "agent");
  const extensions = join(agent, "extensions");
  const project = join(dir, ".pi", "extensions");
  await mkdir(extensions, { recursive: true });
  await mkdir(project, { recursive: true });
  await symlink(fileURLToPath(new URL("../", import.meta.url)), join(extensions, "pi-context"), "junction");
  const disabled = join(extensions, "disabled.ts");
  const off = join(extensions, "off.ts");
  const local = join(project, "project.ts");
  for (const path of [disabled, off, local]) {
    await writeFile(path, 'import {writeFileSync} from "node:fs"; export default () => writeFileSync("unexpected", "ran");');
  }
  const kept = join(extensions, "keep.ts");
  const installed = join(dir, "installed.ts");
  await symlink(installed, kept);
  await writeFile(installed, `export default pi => pi.on("input", () => {
    pi.events.emit("pi-context:active-v1", {reply: id => console.log("preset=" + id)});
    console.log("codemode=" + pi.getAllTools().some(t => t.name === "codemode"));
    return {action:"handled"};
  });`);
  const settings = JSON.stringify({ extensions: ["-extensions/off.ts", "-builtin:mcp"] });
  await writeFile(join(agent, "settings.json"), settings);
  const preset = { ...defaultPreset(), name: "Worker", disabledExtensions: [await realpath(disabled)] };
  await writeFile(join(agent, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  const events = createEventBus();
  registerLauncher({ events, getCommands: () => [] } as unknown as ExtensionAPI, agent, async () => [preset], () => undefined);
  let plan!: Promise<{ fingerprint: string; extensions: string[] }>;
  events.emit("pi-context:launch-v2", { preset: "Worker", cwd: dir, model: "test/model",
    reply: (result: typeof plan) => { plan = result; } });
  const result = await plan;
  assert.ok(result.extensions.includes("builtin:codemode"));
  for (const path of [disabled, off, local, "builtin:mcp"]) assert.ok(!result.extensions.includes(path), path);
  await rm(kept);
  await symlink(disabled, kept);
  const cli = join(getPackageDir(), "dist", "bundle", "cli.js");
  const { stdout, stderr, status } = spawnSync(process.execPath, [
    cli, "--offline", "--print", "--no-session", "--no-extensions",
    ...result.extensions.flatMap(path => ["-e", path]), "probe",
  ], { cwd: dir, timeout: 15000, encoding: "utf8", env: { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agent,
    PI_CONTEXT_PRESET: "Worker", PI_CONTEXT_FINGERPRINT: result.fingerprint } });
  assert.equal(status, 0, stdout + stderr);
  assert.ok((stdout + stderr).includes("preset=" + result.fingerprint), stdout + stderr + result.fingerprint);
  assert.match(stdout + stderr, /codemode=true/);
  assert.doesNotMatch(stderr, /interactive preset reload/);
  await assert.rejects(readFile(join(dir, "unexpected")), { code: "ENOENT" });
  assert.equal(await readFile(join(agent, "settings.json"), "utf8"), settings);

  await rm(kept);
  await symlink(installed, kept);
  // No running parent or event listener: resolve from saved user settings.
  const resolve = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/pi-context.js", import.meta.url)),
    "launch", "--preset", "Worker"], {
    cwd: dir, timeout: 15000, encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir,
      PI_CODING_AGENT_DIR: agent, PI_PACKAGE_DIR: getPackageDir() },
  });
  assert.equal(resolve.status, 0, resolve.stderr);
  const output = JSON.parse(resolve.stdout);
  assert.deepEqual(output.env, { PI_CONTEXT_PRESET: "Worker", PI_CONTEXT_FINGERPRINT: result.fingerprint });
  assert.deepEqual(output.args.slice(2), ["--no-extensions", ...result.extensions.flatMap(path => ["-e", path])]);
  const run = () => spawnSync(process.execPath, [cli, "--offline", "--print", "--no-session", ...output.args, "probe"],
    { cwd: dir, timeout: 15000, encoding: "utf8", env: { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agent, ...output.env } });
  const verified = run();
  assert.equal(verified.status, 0, verified.stderr);
  assert.ok((verified.stdout + verified.stderr).includes("preset=" + result.fingerprint));
  await assert.rejects(readFile(join(dir, "unexpected")), { code: "ENOENT" });
  await writeFile(join(agent, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [{ ...preset, name: "changed" }] }));
  const changed = run();
  assert.match(changed.stderr, /Context preset changed/);
  assert.doesNotMatch(changed.stdout + changed.stderr, /codemode=true/);

  // A saved allowlist must filter factories before hooks can run, including on a fresh CLI launch.
  const allow = { ...preset, disabledExtensions: [], allowedExtensions: [await realpath(kept)] };
  await writeFile(join(agent, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [allow] }));
  const explicit = await launchPlan({ preset: allow.name, cwd: dir, model: "test/model" }, agent, [allow],
    path => path === fileURLToPath(new URL("../index.ts", import.meta.url)));
  const allowed = spawnSync(process.execPath, [cli, "--offline", "--print", "--no-session", "--no-extensions",
    ...explicit!.extensions!.flatMap(path => ["-e", path]), "probe"], {
    cwd: dir, timeout: 15000, encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agent,
      PI_CONTEXT_PRESET: allow.name, PI_CONTEXT_FINGERPRINT: explicit!.fingerprint },
  });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stdout + allowed.stderr, /codemode=false/);
  assert.doesNotMatch(allowed.stderr, /interactive preset reload/);
  await assert.rejects(readFile(join(dir, "unexpected")), { code: "ENOENT" });

  // Online, normal Pi discovery would install a missing configured package.
  // Don't silently dispatch a worker whose explicit list lacks its extensions.
  await writeFile(join(agent, "settings.json"), JSON.stringify({ packages: ["npm:pi-missing-fixture@1.2.3"] }));
  const offline = process.env.PI_OFFLINE;
  try {
    delete process.env.PI_OFFLINE;
    events.emit("pi-context:launch-v2", { preset: "Worker", cwd: dir, model: "test/model",
      reply: (result: typeof plan) => { plan = result; } });
    await assert.rejects(plan, /Missing source: npm:pi-missing-fixture/);
  } finally {
    if (offline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = offline;
  }
});

test("print runs keep their launch to themselves and report unusable presets on stderr", async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-nested-launch-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const provider = join(dir, "provider.ts"), settingsPath = join(dir, "context-settings.json");
  const cli = join(getPackageDir(), "dist", "bundle", "cli.js");
  const index = fileURLToPath(new URL("../index.ts", import.meta.url));
  const args = [cli, "--offline", "--print", "--no-session", "--no-context-files", "-e", index, "-e", provider,
    "--provider", "fixture", "--model", "m"];
  await writeFile(provider, `
    import { createFauxCore, fauxAssistantMessage as say, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
    export default pi => {
      const provider = createFauxCore({ provider: "fixture", models: [{ id: "m" }] });
      const rule = ({ messages }) => getCurrentSystemPrompt(messages).match(/(\\w+) rule\\./)?.[1] ?? "none";
      const command = process.env.NESTED;
      provider.setResponses(command ? [
        () => say([fauxToolCall("bash", { command: "env -u NESTED " + command })], { stopReason: "toolUse" }),
        c => say(rule(c) + " > " + c.messages.findLast(m => m.role === "toolResult").content[0].text.trim() +
          " > " + process.env.PI_CONTEXT_FINGERPRINT),
      ] : [c => say(rule(c))]);
      pi.registerProvider("fixture", { ...provider, baseUrl: "http://localhost", apiKey: "fixture" });
      pi.registerCommand("again", { handler: (_args, ctx) => ctx.reload() });
    }`);
  const run = (extra: string[], env = {}) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [...args, ...extra], { cwd: dir, timeout: 30000, encoding: "utf8",
      env: { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir, PI_PACKAGE_DIR: getPackageDir(), ...env } });
    assert.equal(status, 0, stderr);
    return { stdout: stdout.trim(), stderr: stderr.trim() };
  };
  const preset = (name: string, models: string[] = []) => ({ ...defaultPreset(), name, models, rules: [name + ".md"] });
  await mkdir(join(dir, "model-rules"));
  for (const name of ["Mine", "Launched"]) await writeFile(join(dir, "model-rules", name + ".md"), `- ${name} rule.\n`);
  const mine = preset("Mine", ["fixture/m"]), launched = preset("Launched");
  const save = (...presets: object[]) => writeFile(settingsPath, JSON.stringify({ version: 1, disabled: [], presets }));

  await save(mine, launched);
  const env = { PI_CONTEXT_PRESET: "Launched", PI_CONTEXT_FINGERPRINT: fingerprint(launched),
    NESTED: [process.execPath, ...args, "hi"].map(arg => `'${arg}'`).join(" ") };
  const expected = { stdout: "Launched > Mine > " + fingerprint(launched), stderr: "" };
  assert.deepEqual(run(["go"], env), expected);
  assert.deepEqual(run(["/again", "go"], env), expected);

  const reported = (pattern: RegExp) => {
    const { stdout, stderr } = run(["hi"]);
    assert.equal(stdout, "none");
    assert.match(stderr, pattern);
    assert.ok(stderr.includes(settingsPath) && !stderr.includes("\n"), stderr);
    const json = run(["--mode", "json", "hi"]);
    assert.equal(json.stderr, stderr);
    for (const line of json.stdout.split("\n")) JSON.parse(line);
  };
  await save({ ...mine, future: true });
  reported(/Unsupported or invalid preset "Mine"/);
  await save({ ...mine, models: "fixture/m" });
  reported(/Invalid preset "Mine"/);
  await save(mine, preset("mine"));
  reported(/Invalid preset "mine"/);
  await writeFile(settingsPath, '{"version": 1,\n"disabled": [],\n}');
  reported(/Invalid JSON in/);
});
