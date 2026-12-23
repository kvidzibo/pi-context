import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createEventBus, getPackageDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { startupControls } from "../src/controls.ts";
import { registerLauncher } from "../src/launch.ts";
import { defaultPreset } from "../src/preferences.ts";

test("Worker resolves parent-only extensions and providers per launch, before linked overrides", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-worker-launch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agent = join(dir, "agent");
  const extensions = join(agent, "extensions");
  await mkdir(extensions, { recursive: true });
  await symlink(fileURLToPath(new URL("../", import.meta.url)), join(extensions, "pi-context"), "junction");
  const parent = ["pinote", "git-update", "reload-all", "fork-pane", "kitty-links", "primary-selection",
    "completion-bell", "session-id-footer", "codex-speed"];
  const local = join(extensions, "pi-local.ts");
  const guard = join(extensions, "git-branch-guard.ts");
  const bell = join(dir, "bell.ts");
  await writeFile(bell, "export default () => {}");
  for (const name of [...parent, "pi-local", "git-branch-guard"]) {
    const path = join(extensions, name + ".ts");
    if (name === "completion-bell") await symlink(bell, path);
    else await writeFile(path, "export default () => {}");
  }
  const packages: string[] = [];
  async function pkg(name: string) {
    const root = join(dir, "checkout-" + packages.length);
    packages.push(root);
    await mkdir(root);
    await writeFile(join(root, "package.json"), JSON.stringify({ name, pi: { extensions: ["./index.ts"] } }));
    const path = join(root, "index.ts");
    await writeFile(path, "export default () => {}");
    return path;
  }
  const bridge = await pkg("pi-claude-bridge");
  const cache = await pkg("@kvidzibo/pi-cache-guard");
  const unknown = await pkg("@other/pi-review");
  for (const name of ["pi-review", "pi-child", "pi-browser-connect", "pi-afterword"]) await pkg("@kvidzibo/" + name);
  await writeFile(join(agent, "settings.json"), JSON.stringify({ packages }));
  const settings = join(agent, "context-settings.json");
  await writeFile(settings, JSON.stringify({ version: 1, disabled: [], bundledModels: { worker: ["/agent/pi-child"] } }));
  const events = createEventBus();
  const pi = { events, on() {}, registerEntryRenderer() {}, getCommands: () => [] } as unknown as ExtensionAPI;
  startupControls(pi, settings, agent);
  function launch(model: string, role = "pi-child") {
    let plan!: Promise<{ fingerprint: string; extensions: string[] } | undefined>;
    events.emit("pi-context:launch-v1", { model, role, cwd: dir, reply: (value: typeof plan) => { plan = value; } });
    return plan;
  }
  const common = [guard, cache, unknown, join(extensions, "pi-context", "index.ts")];
  const files = (paths: string[]) => paths.filter(p => !p.startsWith("builtin:")).sort();
  const claude = await launch("claude-bridge/claude-opus-5-6");
  assert.ok(claude);
  assert.deepEqual(files(claude.extensions), [...common, bridge].sort());
  const native = await launch("openai-codex/gpt-6.3-astra");
  assert.ok(native);
  assert.notEqual(native.fingerprint, claude.fingerprint);
  assert.deepEqual(files(native.extensions), [...common].sort());
  assert.deepEqual(files((await launch("local-auto/test"))!.extensions), [...common, local].sort());
  assert.equal(await launch("local-auto/test", "other"), undefined);

  const link = { bundle: "worker", approved: [], overrides: [
    { kind: "extension", path: await realpath(bell), value: false },
    { kind: "extension", path: await realpath(unknown), value: true },
    { kind: "extension", path: await realpath(local), value: false },
  ] };
  await writeFile(settings, JSON.stringify({ version: 1, disabled: [], presets: [
    { name: "Custom", models: ["/agent/pi-child"], link },
    { ...defaultPreset(), name: "Worker", models: ["/agent/other"] },
  ] }));
  const custom = await launch("openai-codex/gpt-6.3-astra");
  assert.ok(custom);
  assert.deepEqual(files(custom.extensions), [...common.filter(p => p !== unknown), local, join(extensions, "completion-bell.ts")].sort());
  assert.equal((await launch("local-auto/test", "other"))!.extensions, undefined);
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

  // Online, normal Pi discovery would install a missing configured package.
  // Don't silently dispatch a worker whose explicit list lacks its extensions.
  await writeFile(join(agent, "settings.json"), JSON.stringify({ packages: ["npm:pi-missing-fixture@1.2.3"] }));
  const offline = process.env.PI_OFFLINE;
  try {
    delete process.env.PI_OFFLINE;
    events.emit("pi-context:launch-v1", { role: "pi-child", cwd: dir, model: "test/model",
      reply: (result: typeof plan) => { plan = result; } });
    await assert.rejects(plan, /Missing source: npm:pi-missing-fixture/);

    // With no matching Worker exclusions, normal discovery can install it.
    const settings = join(agent, "context-settings.json");
    await writeFile(settings, JSON.stringify({ version: 1, disabled: [], bundledModels: { worker: ["/agent/pi-child"] } }));
    const worker = createEventBus();
    startupControls({ events: worker, on() {}, registerEntryRenderer() {}, getCommands: () => [] } as unknown as ExtensionAPI, settings, agent);
    worker.emit("pi-context:launch-v1", { role: "pi-child", cwd: dir, model: "test/model",
      reply: (result: typeof plan) => { plan = result; } });
    assert.equal((await plan).extensions, undefined);
  } finally {
    if (offline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = offline;
  }
});
