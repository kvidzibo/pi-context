import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createEventBus, getPackageDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadBundles } from "../src/bundles.ts";
import { customize, editedLink } from "../src/links.ts";
import { registerLauncher } from "../src/launch.ts";
import { defaultPreset } from "../src/preferences.ts";

test("pi-review launch sends reviewer rules to its provider without parent tools", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-launch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const extensions = join(dir, "extensions");
  await mkdir(extensions);
  await symlink(fileURLToPath(new URL("../", import.meta.url)), join(extensions, "pi-context"), "junction");
  const parent = join(extensions, "parent.ts");
  await writeFile(parent, `export default pi => pi.registerTool({ name: "parent_only", label: "Parent",
    description: "Parent only", parameters: { type: "object", properties: {} }, execute: async () => {} });`);
  await writeFile(join(extensions, "provider.ts"), `
    import { createFauxCore, fauxAssistantMessage, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
    export default pi => {
      const provider = createFauxCore({ provider: "fixture", models: [{ id: "review" }] });
      provider.setResponses([({ messages }) => fauxAssistantMessage(JSON.stringify({
        prompt: getCurrentSystemPrompt(messages), tools: getCurrentTools(messages).map(tool => tool.name)
      }))]);
      pi.registerProvider("fixture", { ...provider, baseUrl: "http://localhost", apiKey: "fixture" });
    }`);
  const base = loadBundles(dir, []).find(b => b.id === "reviewer")!.preset;
  const reviewer = customize(base, "reviewer", "Local reviewer");
  reviewer.models = ["/agent/pi-review"];
  reviewer.disabledExtensions = [await realpath(parent)];
  const presets = [
    { ...defaultPreset(), name: "Parent", models: ["fixture/review"] },
    editedLink(reviewer, base),
  ];
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets }));
  const env = { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: dir, PI_PACKAGE_DIR: getPackageDir() };
  const bin = fileURLToPath(new URL("../bin/pi-context.js", import.meta.url));
  const plan = spawnSync(process.execPath, [bin, "launch", "--role", "pi-review"], {
    cwd: dir, timeout: 15000, encoding: "utf8", env: { ...env, PI_CHILD_MODEL: "fixture/review" },
  });
  assert.equal(plan.status, 0, plan.stderr);
  const output = JSON.parse(plan.stdout);
  const result = spawnSync(process.execPath, [join(getPackageDir(), "dist", "bundle", "cli.js"),
    "--offline", "--print", "--no-session", "--no-context-files", "--no-builtin-tools", "--provider", "fixture",
    "--model", "review", "--system-prompt", "Review pinned changes.", ...output.args, "probe"], {
    cwd: dir, timeout: 15000, encoding: "utf8", env: { ...env, ...output.env },
  });
  assert.equal(result.status, 0, result.stderr);
  const { prompt, tools } = JSON.parse(result.stdout);
  assert.match(prompt, /Review pinned changes\./);
  assert.match(prompt, /Challenge assumptions against evidence/);
  assert.match(prompt, /Never expose credentials/);
  assert.ok(!tools.includes("parent_only"));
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
  await writeFile(kept, `export default pi => pi.on("input", () => {
    pi.events.emit("pi-context:active-v1", {reply: id => console.log("preset=" + id)});
    console.log("codemode=" + pi.getAllTools().some(t => t.name === "codemode"));
    return {action:"handled"};
  });`);
  const settings = JSON.stringify({ extensions: ["-extensions/off.ts", "-builtin:mcp"] });
  await writeFile(join(agent, "settings.json"), settings);
  const preset = { ...defaultPreset(), name: "Worker", models: ["/agent/pi-child"], disabledExtensions: [await realpath(disabled)] };
  await writeFile(join(agent, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  const events = createEventBus();
  registerLauncher({ events, getCommands: () => [] } as unknown as ExtensionAPI, agent, async () => [preset], () => undefined);
  let plan!: Promise<{ fingerprint: string; extensions: string[] }>;
  events.emit("pi-context:launch-v1", { role: "pi-child", cwd: dir, model: "test/model",
    reply: (result: typeof plan) => { plan = result; } });
  const result = await plan;
  assert.ok(result.extensions.includes("builtin:codemode"));
  for (const path of [disabled, off, local, "builtin:mcp"]) assert.ok(!result.extensions.includes(path), path);
  const cli = join(getPackageDir(), "dist", "bundle", "cli.js");
  const { stdout, stderr, status } = spawnSync(process.execPath, [
    cli, "--offline", "--print", "--no-session", "--no-extensions",
    ...result.extensions.flatMap(path => ["-e", path]), "probe",
  ], { cwd: dir, timeout: 15000, encoding: "utf8", env: { HOME: dir, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agent,
    PI_CONTEXT_ROLE: "pi-child", PI_CONTEXT_FINGERPRINT: result.fingerprint } });
  assert.equal(status, 0, stdout + stderr);
  assert.ok((stdout + stderr).includes("preset=" + result.fingerprint), stdout + stderr + result.fingerprint);
  assert.match(stdout + stderr, /codemode=true/);
  assert.doesNotMatch(stderr, /interactive preset reload/);
  await assert.rejects(readFile(join(dir, "unexpected")), { code: "ENOENT" });
  assert.equal(await readFile(join(agent, "settings.json"), "utf8"), settings);

  // No running parent or event listener: resolve from saved user settings.
  const resolve = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/pi-context.js", import.meta.url)),
    "launch", "--role", "pi-child"], {
    cwd: dir, timeout: 15000, encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir,
      PI_CODING_AGENT_DIR: agent, PI_CHILD_MODEL: "test/model", PI_PACKAGE_DIR: getPackageDir() },
  });
  assert.equal(resolve.status, 0, resolve.stderr);
  const output = JSON.parse(resolve.stdout);
  assert.deepEqual(output.env, { PI_CONTEXT_ROLE: "pi-child", PI_CONTEXT_FINGERPRINT: result.fingerprint });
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

  // Online, normal Pi discovery would install a missing configured package.
  // Don't silently dispatch a worker whose explicit list lacks its extensions.
  await writeFile(join(agent, "settings.json"), JSON.stringify({ packages: ["npm:pi-missing-fixture@1.2.3"] }));
  const offline = process.env.PI_OFFLINE;
  try {
    delete process.env.PI_OFFLINE;
    events.emit("pi-context:launch-v1", { role: "pi-child", cwd: dir, model: "test/model",
      reply: (result: typeof plan) => { plan = result; } });
    await assert.rejects(plan, /Missing source: npm:pi-missing-fixture/);
  } finally {
    if (offline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = offline;
  }
});
