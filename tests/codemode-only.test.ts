import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, createEventBus, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager,
  type ExtensionAPI, type ExtensionCommandContext, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import { parse } from "yaml";
import { requestText } from "../src/capture.ts";
import { codemodeOnlyItem, hiddenTools, readCodemodeOnly } from "../src/codemode-only.ts";
import { extensionsPanel } from "../src/extensions.ts";
import { defaultPreset, type Preset } from "../src/preferences.ts";
import { startupContext } from "../src/projection.ts";
import { readCatalog } from "../src/catalog.ts";
import { livePanel } from "../src/live.ts";
import { logDirectory } from "../src/log-files.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

// Extensions load asynchronously, so a test started from a launched child must drop its preset first.
delete process.env.PI_CONTEXT_PRESET;
delete process.env.PI_CONTEXT_FINGERPRINT;

async function offline(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-codemode-only-"));
  const previous = process.env.PI_CODING_AGENT_DIR, state = process.env.XDG_STATE_HOME;
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.XDG_STATE_HOME = join(dir, "state");
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    if (state === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = state;
    await rm(dir, { recursive: true, force: true });
  });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "models-store.json") });
  const models = modelRuntime.getModels().filter(m => m.provider === "openai");
  await modelRuntime.setRuntimeApiKey("openai", "offline-test");
  const path = join(dir, "context-settings.json");
  const key = (m: typeof models[number]) => m.provider + "/" + m.id;
  async function open(model: typeof models[number], mode: "off" | "on" | "only", tools: string[], extension?: InlineExtension) {
    const events = createEventBus();
    const settingsManager = SettingsManager.inMemory({ extensions: ["-builtin:codemode"], ...mode !== "off" && { codemode: { mode } } });
    const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, eventBus: events, noExtensions: true, noSkills: true,
      noContextFiles: true, additionalExtensionPaths: [join(root, "index.ts"), ...mode === "off" ? [] : [join(root, "codemode", "index.ts")]],
      extensionFactories: [{ name: "codemode", builtin: true, replaceable: true, factory: createCodemodeExtension() }, ...extension ? [extension] : []] });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const { runtime } = resourceLoader.getExtensions();
    const { session } = await createAgentSession({ cwd: dir, agentDir: dir, settingsManager, modelRuntime, model, resourceLoader,
      sessionManager: SessionManager.inMemory(dir), tools });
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
    return {
      session,
      // Before and after a prompt, Live must match the next request.
      live: () => livePanel(session.sessionManager.buildSessionProjection().messages, undefined, { tab: "Live", selected: {} },
        undefined, undefined, hiddenTools(runtime, model, readCodemodeOnly(path))).items.flatMap(item => item.children ?? [])
        .filter(item => item.label === "Tool declarations").flatMap(item => JSON.parse(item.raw).map((tool: { name: string }) => tool.name)).sort(),
      logged: async () => {
        const directory = logDirectory(dir);
        const entries = await Promise.all((await readdir(directory, { recursive: true })).filter(name => name.endsWith(".json"))
          .map(async name => JSON.parse(await readFile(join(directory, name), "utf8"))));
        const { context } = entries.find(entry => entry.session === session.sessionId);
        return Object.keys(context).filter(part => part.startsWith("tool:")).map(part => part.slice(5)).sort();
      },
      send: async () => { await session.prompt("Offline test"); return request.messages as any[]; },
      project: async (launchTools?: string[]) => {
        const { presets } = await readCatalog(path, dir);
        const data = await startupContext({ ...runtime, events }, session.extensionRunner.createCommandContext(),
          dir, presets.find(p => p.models.includes(key(model))), { codemodeOnly: readCodemodeOnly(path), launchTools });
        return data.messages[0];
      },
    };
  }
  return { models, path, key, open };
}

test("listed models get codemode only with the preset's short descriptions, and the projection matches the request", async t => {
  const { models: [listed, other], path, key, open } = await offline(t);
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], codemodeOnly: [key(listed)],
    bundledModels: { minimal: [key(listed), key(other)] } }));
  for (const [model, mode] of [[listed, "on"], [other, "on"], [other, "only"]] as const) {
    const opened = await open(model, mode, ["read", "bash", "edit", "write", "codemode"]);
    const project = async () => {
      const { content, toolsAdded } = await opened.project();
      return { prompt: content as string, tools: toolsAdded!.map(tool => tool.name).sort() };
    };
    const before = await project();
    const system = (await opened.send()).find(m => m.role === "system");
    const text = JSON.stringify(system);
    const only = model === listed || mode === "only";
    const names = only ? ["codemode"] : ["bash", "codemode", "edit", "read", "write"];
    assert.deepEqual(system.toolsAdded.map((tool: any) => tool.name).sort(), names);
    assert.deepEqual(opened.live(), names);
    assert.deepEqual(await opened.logged(), names);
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

test("a captured transcript has the tools and prompt that were sent", async t => {
  initTheme("dark");
  const { models: [listed, other], path, key, open } = await offline(t);
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], codemodeOnly: [key(listed)], presets: [] }));
  const force = { name: "force", factory: (pi: ExtensionAPI) => { pi.on("before_agent_start", () => ({ systemPrompt: "Forced prompt" })); } };
  for (const [model, extension] of [[listed, undefined], [other, force], [listed, force]] as const) {
    const { session, send } = await open(model, "on", ["read", "bash", "edit", "write", "codemode"], extension);
    let directory = "";
    const capture = async (choices: number[]) => {
      const keys = [..."\x1b[Z,\x1b[Z,\x1b[Z".split(","), ...choices.flatMap(choice => ["\x1b[H", ...Array(choice).fill("\x1b[B"), "\r"])];
      const base = session.extensionRunner.createCommandContext();
      const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text };
      const ctx = Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(base), mode: { value: "tui" }, ui: { value: { ...base.ui, theme,
        setWidget(_: string, bar: any) { if (bar) directory = / saved · (.+\/pi-context-[\da-f-]{36}) {3}open in /.exec(bar({}, theme).render(500)[0])![1]; }, custom: async (factory: any) => {
          let closed = false, result: unknown;
          const menu = factory({ requestRender() {}, terminal: { rows: 40, columns: 160 } }, theme, getKeybindings(), (value: unknown) => { closed = true; result = value; });
          while (!closed) { menu.render(160); menu.handleInput(keys.shift() ?? "\x1b"); }
          return result;
        } } } });
      await session.extensionRunner.getCommand("pi-context")!.handler("", ctx as ExtensionCommandContext);
    };
    const files = new Set<string>();
    for (const [choices, read] of [[[0], undefined], [[1], (text: string) => parse(text)], [[1], (text: string) => JSON.parse(text)]] as const) {
      await capture([...choices]);
      const messages = await send();
      t.after(() => rm(directory, { recursive: true, force: true }));
      const saved = (await readdir(directory)).find(file => !files.has(file))!;
      files.add(saved);
      const text = await readFile(join(directory, saved), "utf8");
      const sent = messages.filter(m => m.role === "system");
      const expected = sent.map(m => ({ content: m.content, sections: m.sections, tools: m.toolsAdded?.map((tool: any) => tool.name) }));
      if (read) {
        assert.deepEqual(read(text).messages.filter((m: any) => m.role === "system")
          .map((m: any) => ({ content: m.content, sections: m.sections, tools: m.toolsAdded?.map((tool: any) => tool.name) })), expected);
      } else {
        // The reading view transforms text but keeps tool names.
        const shown = requestText({ messages: sent }, "Normalized YAML");
        const system = (value: any) => value.request.messages.filter((m: any) => m.role === "system");
        assert.deepEqual(JSON.parse(JSON.stringify(system(parse(text)))), JSON.parse(JSON.stringify(system(parse(shown)))));
      }
      if (extension) assert.deepEqual(expected.map(m => m.content), ["Forced prompt"]);
      if (model === listed) assert.deepEqual(expected.flatMap(m => m.tools ?? []), ["codemode"]);
    }
  }
});

test("a preset with launch tools is projected as a session started with only those tools", async t => {
  const { models: [listed, other], path, key, open } = await offline(t);
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], codemodeOnly: [key(listed)], presets: [] }));
  const all = ["read", "bash", "edit", "write", "codemode"];
  for (const model of [listed, other]) {
    const parent = await open(model, "on", [...all, "grep"]);
    // Launch tools can be missing from the session and in another order.
    parent.session.setActiveToolsByName(model === listed ? all : ["write", "read", "grep", "codemode"]);
    for (const launchTools of [["read", "bash"], ["read", "bash", "grep"]]) {
      const launched = await (await open(model, "on", launchTools)).project();
      for (const projected of [await parent.project(launchTools), (await parent.send(), await parent.project(launchTools))]) {
        assert.deepEqual(projected.toolsAdded!.map(tool => tool.name).sort(), launchTools.slice().sort());
        assert.equal(projected.content, launched.content);
      }
    }
  }
});

test("an excluded tool declaration is neither exported nor sent, and its later removal isn't announced", async t => {
  const { models: [listed, model], path, key, open } = await offline(t);
  const tools = ["read", "bash", "edit", "write", "lookup", "codemode"];
  const extension = { name: "lookup", factory: (pi: ExtensionAPI) => pi.registerTool({ name: "lookup", label: "lookup",
    description: "Look up a record. ", parameters: { type: "object", properties: { id: { type: "string" } } },
    outputSchema: { type: "object", properties: { title: { type: "string", description: "Record title" } }, required: ["title"] },
    execute: async () => ({ content: [], details: {}, structuredContent: { title: "" } }) }) };
  const names = (added: { name: string }[] = []) => added.map(tool => tool.name).sort();
  const save = (text?: { name: string }) => writeFile(path, JSON.stringify({ version: 1, disabled: [], codemodeOnly: [key(listed)], presets: [{ name: "Custom",
    models: [key(model)], agents: "auto", rules: [], disabledExtensions: [],
    disabled: text ? [{ source: "tool:" + text.name, text: JSON.stringify(text), occurrence: 0, count: 1 }] : [] }] }));
  for (const mode of ["off", "on", "only"] as const) {
    await save();
    const all = await open(model, mode, tools, extension);
    const declared = (await all.project()).toolsAdded!;
    const sent = (await all.send())[0].toolsAdded as typeof declared;
    assert.deepEqual(names(sent), names(declared));
    assert.equal(names(sent).join(), { off: "bash,edit,lookup,read,write", on: "bash,codemode,edit,lookup,read,write", only: "codemode" }[mode]);
    if (mode === "on") assert.match(sent.find(tool => tool.name === "lookup")!.description!, /\n\nCodemode: /);
    // Saved from the preview, or with everything a request declares.
    for (const saved of [...declared, ...sent]) {
      await save(saved);
      const { session, project, send } = await open(model, mode, tools, extension);
      const rest = names(declared).filter(name => name !== saved.name);
      assert.deepEqual(names((await project()).toolsAdded), rest, mode);
      assert.deepEqual(names((await send())[0].toolsAdded), rest, mode);
      session.setActiveToolsByName([]);
      const messages = await send();
      // Without codemode, Pi declares the tools that codemode only had hidden.
      assert.deepEqual(names(messages.flatMap(m => m.toolsRemoved ?? [])), names(messages.flatMap(m => m.toolsAdded ?? [])), mode);
    }
    for (const change of [{ description: "Changed" }, { parameters: { type: "object" } }]) {
      await save({ ...declared[0], ...change });
      assert.deepEqual(names((await (await open(model, mode, tools, extension)).send())[0].toolsAdded), names(declared));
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
  const allowlist = (name: string, allowedExtensions?: string[]) => ({ ...defaultPreset(), name, allowedExtensions });
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [allowlist("Built-in", ["builtin:codemode"]), allowlist("Own", [own]),
    allowlist("Both", ["builtin:codemode", own]), allowlist("None", []), allowlist("Denylist"),
    { ...allowlist("Denied"), disabledExtensions: [own] }] }));
  await item("/ext/other.ts").enter!();
  assert.match(notices.at(-1)!, /Disable \/ext\/other\.ts/);
  assert.match(notices.at(-1)!, /Enable codemode under Extensions in these presets, or they lose Codemode: Built-in, Denied\./);
  assert.deepEqual(readCodemodeOnly(path), ["test/opus"]);
  assert.equal(item().value, "test/opus");
  assert.deepEqual(await extensions(), [own, "-builtin:codemode"]);
  await item().enter!();
  assert.deepEqual(readCodemodeOnly(path), []);
  assert.deepEqual(await extensions(), [own]);
  assert.match(notices.at(-1)!, /Enable builtin:codemode under Extensions in these presets, or they lose Codemode: Own\./);

  // An unreadable list is left for the user to repair, and Codemode stays on.
  const invalid = JSON.stringify({ version: 1, disabled: [], codemodeOnly: ["test/opus", 1] });
  await writeFile(path, invalid);
  await assert.rejects(async () => item().enter!(), /Repair invalid codemodeOnly/);
  assert.equal(await readFile(path, "utf8"), invalid);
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
