import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, createEventBus, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { codemodeOnlyItem, readCodemodeOnly } from "../src/codemode-only.ts";
import { extensionsPanel } from "../src/extensions.ts";
import { defaultPreset, type Preset } from "../src/preferences.ts";
import { startupContext } from "../src/projection.ts";
import { readCatalog } from "../src/catalog.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

// Extensions load asynchronously, so a test started from a launched child must drop its preset first.
delete process.env.PI_CONTEXT_PRESET;
delete process.env.PI_CONTEXT_FINGERPRINT;

test("listed models get codemode only with the preset's short descriptions, and the projection matches the request", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-codemode-only-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "models-store.json") });
  const [listed, other] = modelRuntime.getModels().filter(m => m.provider === "openai");
  await modelRuntime.setRuntimeApiKey("openai", "offline-test");
  const key = (m: typeof listed) => m.provider + "/" + m.id;
  const path = join(dir, "context-settings.json");
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], codemodeOnly: [key(listed)],
    bundledModels: { minimal: [key(listed), key(other)] } }));
  for (const [model, mode] of [[listed, "on"], [other, "on"], [other, "only"]] as const) {
    const events = createEventBus();
    const settingsManager = SettingsManager.inMemory({ extensions: ["-builtin:codemode"], codemode: { mode } });
    const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, eventBus: events, noExtensions: true, noSkills: true,
      noContextFiles: true, additionalExtensionPaths: [join(root, "index.ts"), join(root, "codemode", "index.ts")],
      extensionFactories: [{ name: "codemode", builtin: true, replaceable: true, factory: createCodemodeExtension() }] });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const { runtime } = resourceLoader.getExtensions();
    const { session } = await createAgentSession({ cwd: dir, agentDir: dir, settingsManager, modelRuntime, model, resourceLoader,
      sessionManager: SessionManager.inMemory(dir), tools: ["read", "bash", "edit", "write", "codemode"] });
    t.after(() => session.dispose());
    let request: any;
    session.agent.streamFunction = (_model, context) => {
      request = structuredClone(context);
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: "assistant", api: model.api, model: model.id, provider: model.provider, timestamp: Date.now(),
        content: [{ type: "text", text: "Done" }], stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      stream.push({ type: "done", reason: "stop", message });
      return stream;
    };
    await session.bindExtensions({});
    const project = async () => {
      const { presets } = await readCatalog(path, dir);
      const data = await startupContext({ ...runtime, events }, session.extensionRunner.createCommandContext(),
        dir, presets.find(p => p.models.includes(key(model))), { codemodeOnly: readCodemodeOnly(path) });
      const [{ content, toolsAdded }] = data.messages;
      return { prompt: content as string, tools: toolsAdded!.map(tool => tool.name).sort() };
    };
    const before = await project();
    await session.prompt("Offline test");
    const system = request.messages.find((m: any) => m.role === "system");
    const text = JSON.stringify(system);
    const only = model === listed || mode === "only";
    const names = only ? ["codemode"] : ["bash", "codemode", "edit", "read", "write"];
    assert.deepEqual(system.toolsAdded.map((tool: any) => tool.name).sort(), names);
    assert.equal(text.includes("<codemode>"), only);
    // Minimal's wording reaches the model once, either in the section or in the declaration.
    assert.equal(text.split("Create or overwrite a file, creating parent directories.").length, 2);
    assert.ok(!text.includes("Automatically creates parent directories"));
    assert.ok(!text.includes("Each edits[].oldText must exactly"));
    for (const projected of [before, await project()]) {
      assert.deepEqual(projected.tools, names);
      const section = (value: string) => value.match(/<codemode>\n[\s\S]*?\n<\/codemode>/)?.[0];
      assert.equal(section(projected.prompt), system.sections.codemode && section(system.sections.codemode));
      assert.equal(projected.prompt.includes("- Use read to examine files"), true);
      assert.equal(projected.prompt.split("- Use read to examine files").length, 2);
    }
  }
});

test("the menu saves listed models and switches Pi's built-in codemode off and back on", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-codemode-menu-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json"), settings = join(dir, "settings.json");
  await writeFile(settings, JSON.stringify({ extensions: [] }));
  const own = join(root, "codemode", "index.ts");
  const notices: string[] = [];
  let pick = 0;
  const ctx = { cwd: dir, ui: { select: async (_: string, choices: string[]) => choices.at(pick), notify: (m: string) => notices.push(m) } } as unknown as ExtensionCommandContext;
  const item = (source = "builtin:codemode") => codemodeOnlyItem(ctx, dir, source, async () => "test/opus");
  const extensions = async () => JSON.parse(await readFile(settings, "utf8")).extensions;
  await assert.rejects(async () => item().enter!(), /Enable pi-context's codemode extension/);
  assert.deepEqual([readCodemodeOnly(path), await extensions()], [[], []]);
  await writeFile(settings, JSON.stringify({ extensions: [own] }));
  await item("/ext/other.ts").enter!();
  assert.match(notices.at(-1)!, /Disable \/ext\/other\.ts/);
  assert.deepEqual(readCodemodeOnly(path), ["test/opus"]);
  assert.equal(item().value, "test/opus");
  assert.deepEqual(await extensions(), [own, "-builtin:codemode"]);
  await item().enter!();
  assert.deepEqual(readCodemodeOnly(path), []);
  assert.deepEqual(await extensions(), [own]);

  // The unused entry is hidden, but switching to an allowlist still keeps it.
  const tool = { name: "codemode", description: "", sourceInfo: { path: "builtin:codemode" } };
  const pi = { getActiveTools: () => [], getAllTools: () => [tool], getCommands: () => [] } as unknown as ExtensionAPI;
  const draft: Preset = { ...defaultPreset(), name: "Draft" };
  const panel = await extensionsPanel(pi, ctx, dir, new Set(), draft);
  assert.ok(!panel.items.some(row => row.source === own));
  pick = 1;
  await panel.actions!();
  assert.ok(draft.allowedExtensions!.includes(own));
});
