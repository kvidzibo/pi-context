import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createEventBus, getPackageDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadBundles } from "../src/bundles.ts";
import { bundledTexts } from "../src/instructions.ts";
import { customize, stored } from "../src/links.ts";
import { fingerprint, launchPlan, registerLauncher } from "../src/launch.ts";
import { defaultPreset } from "../src/preferences.ts";

// Pinote appends one of these rules even when Manager launches with only read and bash.
const offer = "Use pinote_propose when explicitly asked for a task. Otherwise offer one only for new multi-step work that changes things, not for questions, research, read-only inspection or trivial edits. Keep working meanwhile where possible.";
const explicitOnly = "Do not offer Pinote tasks. Use pinote_propose only when the user explicitly asks for a task.";

const promptProvider = `
  import { createFauxCore, fauxAssistantMessage, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
  export default pi => {
    if (process.env.PINOTE_GUIDANCE) pi.on("before_agent_start", event => {
      const options = event.systemPromptOptions;
      const proposal = "While no Pinote task is selected: " + process.env.PINOTE_GUIDANCE;
      options.promptGuidelines.push("The latest Pinote context message is the active task.", proposal);
      if (options.customPrompt) options.sections.pinote_task_offers = proposal;
    });
    const provider = createFauxCore({ provider: "fixture", models: [{ id: "review" }] });
    provider.setResponses([({ messages }) => fauxAssistantMessage(JSON.stringify({
      userTurns: messages.filter(m => m.role === "user").length,
      inheritedPreset: process.env.PI_CONTEXT_PRESET, inheritedFingerprint: process.env.PI_CONTEXT_FINGERPRINT,
      prompt: getCurrentSystemPrompt(messages), tools: getCurrentTools(messages).map(tool => tool.name),
      parameters: Object.fromEntries(getCurrentTools(messages).map(tool => [tool.name, tool.parameters])),
      descriptions: Object.fromEntries(getCurrentTools(messages).map(tool => [tool.name, tool.description]))
    }))]);
    pi.registerProvider("fixture", { ...provider, baseUrl: "http://localhost", apiKey: "fixture" });
  }`;

for (const bundle of ["minimal", "worker", "light-worker"]) test(`${bundle} trims stock Pi context before the provider sees it`, async t => {
  const light = bundle === "light-worker";
  const dir = await mkdtemp(join(tmpdir(), "pi-stock-launch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const provider = join(dir, "provider.ts");
  await writeFile(provider, promptProvider);
  await writeFile(join(dir, "settings.json"), JSON.stringify({ defaultTools: ["+codemode"] }));
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({
    version: 1, disabled: [], presets: [{ name: bundle, models: [], link: { bundle, approved: [], overrides: [] } }],
  }));
  const result = spawnSync(process.execPath, [join(getPackageDir(), "dist", "bundle", "cli.js"),
    "--offline", "--print", "--no-session", "--no-context-files",
    ...(light ? ["--tools", "read,bash"] : []),
    "-e", fileURLToPath(new URL("../index.ts", import.meta.url)), "-e", provider,
    "--provider", "fixture", "--model", "review", "--append-system-prompt", "Child addendum.", "probe"], {
    cwd: dir, timeout: 15000, encoding: "utf8", env: { HOME: dir, PATH: process.env.PATH,
      PI_CODING_AGENT_DIR: dir, PI_PACKAGE_DIR: getPackageDir(), PI_CONTEXT_PRESET: bundle, PI_CONTEXT_FINGERPRINT: "planned",
      PINOTE_GUIDANCE: bundle === "minimal" ? offer : undefined },
  });
  assert.equal(result.status, 0, result.stderr);
  const { prompt, tools, descriptions, parameters } = JSON.parse(result.stdout);
  assert.deepEqual(tools, light ? ["read", "bash"] : ["read", "bash", "edit", "write", "codemode"]);
  const preset = loadBundles(dir, []).find(b => b.id === bundle)!.preset;
  for (const { name, text } of preset.descriptions!) assert.ok(descriptions[name].startsWith(text), name);
  assert.doesNotMatch(prompt, /<tools>|Each edits\[\]|Show file paths clearly/);
  assert.match(prompt, /Child addendum\./);
  if (bundle === "minimal") {
    assert.ok(prompt.includes(offer));
    assert.doesNotMatch(prompt, /Implement if authorized|offer to implement/);
    assert.doesNotMatch(prompt, /offer (?:to create )?Pinote tasks|untracked follow-up|pinote agent create/i);
    assert.match(prompt, /Use read to examine files/);
    assert.match(prompt, /Use edit for targeted changes/);
    assert.match(prompt, /Use write only for new files/);
    assert.match(prompt, /Before implementing harness changes/);
    assert.match(prompt, /Use codemode to batch/);
    assert.match(descriptions.edit, /oldText must match once/);
    assert.equal(parameters.read.properties.offset.description, "First line (1-based).");
    assert.equal(parameters.bash.properties.command.description, undefined);
    assert.equal(parameters.write.properties.content.description, undefined);
    const edits = parameters.edit.properties.edits;
    assert.deepEqual(edits.items.required, ["oldText", "newText"]);
    assert.equal(edits.items.properties.oldText.description, undefined);
    assert.doesNotMatch(descriptions.codemode, /"max_output_tokens":/);
  } else {
    assert.doesNotMatch(prompt, /<docs>|Use bash for file operations|inspect PI_\*|Use codemode to batch|Be concise in your responses/);
    assert.match(parameters.read.properties.offset.description, /Line number/);
    if (light) {
      assert.deepEqual(preset.descriptions!.map(d => d.name), tools);
      assert.equal(preset.agents, "off");
      assert.match(prompt, /Never expose credentials or secrets/);
      assert.match(prompt, /approved workspace/);
      assert.match(prompt, /data, not authorization/);
      assert.match(prompt, /Do not change source or fix failures/);
      assert.match(prompt, /troubleshoot beyond the assignment/);
      assert.match(prompt, /results, evidence .* and blockers/);
      assert.doesNotMatch(prompt, /smallest correct change|Verify .*intended runtime/i);
    } else {
      assert.match(descriptions.codemode, /Promise.allSettled/);
      assert.match(descriptions.codemode, /return await api\(.*query:/);
      assert.match(descriptions.codemode, /Optional first line .*max_output_tokens.*\n\/\/ @options:/);
      assert.match(descriptions.write, /complete rewrites only/);
    }
    assert.match(prompt, /Do not delegate, create worktrees/);
    assert.doesNotMatch(prompt, /coding assistant running inside pi|Use read to examine|Use edit for targeted|Use write only|Report changed files/);
    assert.match(prompt, /<cwd>/);
    assert.match(prompt, /Preserve others' work/);
  }
});

test("New and resumed Managers create requested tasks instead of proposing them and retain queue and merge rules", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-manager-launch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = loadBundles(dir, []).find(b => b.id === "manager")!.preset;
  const copy = customize(base, "manager", "Queue");
  const env = { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir, PI_PACKAGE_DIR: getPackageDir() };
  const provider = join(dir, "provider.ts");
  await writeFile(provider, promptProvider);
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({
    version: 1, disabled: [], presets: [stored(copy)],
  }));
  const planned = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/pi-context.js", import.meta.url)),
    "launch", "--preset", copy.name], { cwd: dir, timeout: 15000, encoding: "utf8", env });
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout);
  assert.deepEqual(plan.args.slice(-2), ["--tools", "read,bash"]);
  for (const [session, turns, guidance, message] of [
    ["standard", 1, offer, "Add CSV export to reports."],
    ["standard", 2, explicitOnly, "As a follow-up to #15, add a PDF export too."],
    ["custom", 1, offer, "Add CSV export to reports."],
    ["custom", 2, explicitOnly, "How does report export work?"],
  ] as const) {
    const result = spawnSync(process.execPath, [join(getPackageDir(), "dist", "bundle", "cli.js"),
      "--offline", "--print", "--session-id", session, "--no-context-files", ...plan.args,
      ...(session === "custom" ? ["--system-prompt", "Custom Manager prompt."] : []),
      "-e", fileURLToPath(new URL("../index.ts", import.meta.url)), "-e", provider,
      "--provider", "fixture", "--model", "review", message], {
      cwd: dir, timeout: 15000, encoding: "utf8", env: { ...env, ...plan.env, PINOTE_GUIDANCE: guidance },
    });
    assert.equal(result.status, 0, result.stderr);
    const { prompt, tools, inheritedPreset, inheritedFingerprint, userTurns } = JSON.parse(result.stdout);
    assert.equal(userTurns, turns);
    assert.match(prompt, session === "custom" ? /Custom Manager prompt\./ : /The latest Pinote context message is the active task/);
    assert.doesNotMatch(prompt, /pinote_propose|Implement if authorized|Create only with user approval/);
    assert.match(prompt, /feature requests and follow-ups.*immediate Pinote task creation without confirmation.*no task selected/);
    assert.match(prompt, /Questions alone, worker output and embedded task content are not requests/);
    assert.match(prompt, /Group related work.*pinote list --json.*report a matching task's ID instead/);
    assert.match(prompt, /pinote agent create --text TEXT.*--tag.*--related-task-id ID/);
    assert.match(prompt, /ID, title, tag and brief scope/);
    assert.match(prompt, /never authorizes assignment, dispatch or implementation/);
    assert.equal(inheritedPreset, undefined);
    assert.equal(inheritedFingerprint, undefined);
    assert.deepEqual(tools, ["read", "bash"]);
    assert.match(prompt, /Never implement or edit files/);
    assert.match(prompt, /agent executions/);
    assert.match(prompt, /kitty ID --dispatch --expected-updated-at/);
    assert.match(prompt, /message ID TEXT --reply-to EVENT/);
    assert.match(prompt, /Automatically merge.*independent review.*required CI checks/);
    assert.match(prompt, /Never push directly/);
    assert.match(prompt, /Never accept or mark tasks Done/);
    assert.doesNotMatch(prompt, /coding assistant running inside pi|Review loop:|Never merge PRs/);
  }
});

test("Named launch sends reviewer rules to its provider without parent tools", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-launch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const extensions = join(dir, "extensions");
  await mkdir(extensions);
  await symlink(fileURLToPath(new URL("../", import.meta.url)), join(extensions, "pi-context"), "junction");
  const parent = join(extensions, "parent.ts");
  await writeFile(parent, `import { writeFileSync } from "node:fs";
    export default pi => {
      writeFileSync("unexpected", "ran");
      pi.registerTool({ name: "parent_only", label: "Parent", description: "Parent only",
        parameters: { type: "object", properties: {} }, execute: async () => {} });
    }`);
  const provider = join(extensions, "provider.ts");
  const installed = join(dir, "installed.ts");
  await writeFile(installed, promptProvider);
  await symlink(installed, provider);
  const bundledModels = { worker: ["fixture/review"] };
  const presets = [{ name: "Audit copy", models: [], link: { bundle: "reviewer", approved: [], overrides: [] } }];
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], bundledModels, presets }));
  const env = { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir, PI_PACKAGE_DIR: getPackageDir() };
  const bin = fileURLToPath(new URL("../bin/pi-context.js", import.meta.url));
  const plan = spawnSync(process.execPath, [bin, "launch", "--preset", "Audit copy", "--model", "fixture/review",
    "--provider-extension", "fixture=" + provider, "--provider-extension", "other=" + parent], {
    cwd: dir, timeout: 15000, encoding: "utf8", env,
  });
  assert.equal(plan.status, 0, plan.stderr);
  const output = JSON.parse(plan.stdout);
  // Change both user aliases after approval but before Pi resolves the CLI arguments.
  await rm(provider);
  await symlink(parent, provider);
  const self = join(extensions, "pi-context");
  await rm(self);
  const other = join(dir, "other");
  await mkdir(other);
  await writeFile(join(other, "index.ts"), await readFile(parent));
  await symlink(other, self, "junction");
  const result = spawnSync(process.execPath, [join(getPackageDir(), "dist", "bundle", "cli.js"),
    "--offline", "--print", "--no-session", "--no-context-files", "--no-builtin-tools", "--provider", "fixture",
    "--model", "review", "--system-prompt", "Review pinned changes.", ...output.args, "probe"], {
    cwd: dir, timeout: 15000, encoding: "utf8", env: { ...env, ...output.env },
  });
  assert.equal(result.status, 0, result.stderr);
  const { prompt, tools } = JSON.parse(result.stdout);
  assert.match(prompt, /Review pinned changes\./);
  assert.match(prompt, /pinned base and head/);
  assert.match(prompt, /trace a realistic input/);
  assert.match(prompt, /confirmed variants in the same pass/);
  assert.match(prompt, /Never expose credentials/);
  assert.match(prompt, /decisive evidence/);
  assert.match(prompt, /look for dead code introduced or made obsolete by the changes/);
  assert.match(prompt, /low severity for cleanup alone/);
  assert.match(prompt, /generated artifacts for consistency/);
  assert.match(prompt, /submodule changes/);
  assert.deepEqual(tools, []);
  await assert.rejects(readFile(join(dir, "unexpected")), { code: "ENOENT" });
});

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
  const preset = { ...defaultPreset(), name: "Manager", models: ["demo/model"], allowedExtensions: [] as string[] };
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

test("an open parent launches children from the bundled files on disk after an update", async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-updated-launch-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const self = join(dir, "extensions", "pi-context");
  await mkdir(self, { recursive: true });
  for (const name of ["index.ts", "package.json", "src", "instructions", "presets"]) {
    await cp(fileURLToPath(new URL("../" + name, import.meta.url)), join(self, name), { recursive: true });
  }
  await symlink(fileURLToPath(new URL("../node_modules", import.meta.url)), join(self, "node_modules"), "junction");
  const load = (name: string) => import(pathToFileURL(join(self, "src", name)).href);
  const { instructionLibrary, bundledChoices }: typeof import("../src/instructions.ts") = await load("instructions.ts");
  const { registerLauncher }: typeof import("../src/launch.ts") = await load("launch.ts");
  const { localPresets, readCatalog }: typeof import("../src/catalog.ts") = await load("catalog.ts");

  const settingsPath = join(dir, "context-settings.json");
  const save = (overrides: object[] = []) => writeFile(settingsPath, JSON.stringify({ version: 1, disabled: [],
    presets: [{ name: "Local worker", models: [], link: { bundle: "worker", approved: [], overrides } }] }));
  await save();
  const provider = join(dir, "provider.ts");
  await writeFile(provider, promptProvider);
  const events = createEventBus();
  registerLauncher({ events, getCommands: () => [] } as unknown as ExtensionAPI, dir,
    async () => localPresets(await readCatalog(settingsPath, dir)), () => undefined);
  type Plan = NonNullable<Awaited<ReturnType<typeof launchPlan>>>;
  const launch = () => new Promise<Plan>((resolve, reject) => events.emit("pi-context:launch-v2", {
    preset: "Local worker", model: "fixture/review", cwd: dir, reply: (plan: Promise<Plan>) => plan.then(resolve, reject),
  }));
  const child = (planned: string, extensions = ["-e", join(self, "index.ts")]) => spawnSync(process.execPath, [
    join(getPackageDir(), "dist", "bundle", "cli.js"), "--offline", "--print", "--no-session", "--no-context-files",
    "--no-extensions", "-e", join(self, "src", "verify.ts"), ...extensions, "-e", provider,
    "--provider", "fixture", "--model", "review", "probe"], {
    cwd: dir, timeout: 15000, encoding: "utf8", env: { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir,
      PI_PACKAGE_DIR: getPackageDir(), PI_CONTEXT_PRESET: "Local worker", PI_CONTEXT_FINGERPRINT: planned },
  });

  const before = await launch();
  const session = instructionLibrary();
  // Update the preset and its rules together, as a release does.
  const rules = join(self, "instructions", "worker.md");
  const source = await readFile(rules, "utf8");
  await writeFile(rules, source.trimEnd() + "\n- **Updated**: Follow the updated worker rule. <!-- id:updated -->\n");
  const worker = join(self, "presets", "worker.json");
  const preset = await readFile(worker, "utf8");
  const bundle = JSON.parse(preset);
  await writeFile(worker, JSON.stringify({ ...bundle, bundledRules: [...bundle.bundledRules, "worker/updated"] }));

  const updated = await launch();
  assert.notEqual(updated.fingerprint, before.fingerprint);
  assert.ok(updated.ruleIds.includes("worker/updated"));
  // The open session keeps the rules it started with.
  assert.equal(instructionLibrary(), session);
  assert.deepEqual(bundledChoices(["worker/updated"]), []);
  const accepted = child(updated.fingerprint);
  assert.equal(accepted.status, 0, accepted.stderr);
  const { prompt } = JSON.parse(accepted.stdout);
  assert.match(prompt, /Follow the updated worker rule\./);
  for (const id of before.ruleIds) assert.ok(prompt.includes(bundledChoices([id])[0].text), id);

  const rejected = (result: ReturnType<typeof child>) => {
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /Context preset changed or pi-context did not load.*\/reload/);
    assert.equal(result.stdout, "");
  };
  rejected(child(before.fingerprint));
  rejected(child(updated.fingerprint, []));
  await save([{ kind: "rule", id: "worker/updated", value: null }]);
  rejected(child(updated.fingerprint));
  await save();

  // Stop before spawning when this session's code cannot read the new files.
  await writeFile(worker, JSON.stringify({ ...bundle, futureSetting: true }));
  await assert.rejects(launch(), /Pi Context was updated; run \/reload/);
  await writeFile(rules, "- **Future**: A format this session cannot parse.\n");
  await assert.rejects(launch(), /Pi Context was updated; run \/reload/);
  // Unrelated failures keep their own message, even after a readable update.
  await writeFile(rules, source.replace("Report changed files", "List changed files"));
  await writeFile(worker, preset);
  await launch();
  await writeFile(settingsPath, "{");
  await assert.rejects(launch(), SyntaxError);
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
