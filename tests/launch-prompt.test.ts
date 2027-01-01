import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createEventBus, getPackageDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadBundles } from "../src/bundles.ts";
import { customize, stored } from "../src/links.ts";
import type { launchPlan } from "../src/launch.ts";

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
