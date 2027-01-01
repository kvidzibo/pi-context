import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type CompactionSettings, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compactAtItem, overrideCompaction } from "../src/compact-at.ts";
import { startupControls } from "../src/controls.ts";
import { defaultPreset } from "../src/preferences.ts";
import { withLaunchEnv } from "./launch-env.ts";

async function open(t: TestContext, compactAt: number, compaction: CompactionSettings, router?: { contextWindow?: number }) {
  const dir = await mkdtemp(join(tmpdir(), "pi-compact-at-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "models-store.json") });
  const physical = modelRuntime.getModels().find(m => m.provider === "openai" && m.contextWindow >= 100_000)!;
  await modelRuntime.setRuntimeApiKey(physical.provider, "offline-test");
  const state = { input: 0, physical };
  if (router) modelRuntime.registerVirtualModel({ provider: "router", id: "auto", name: "Auto", ...router,
    route: () => ({ model: state.physical, thinkingLevel: "off" }) });
  const model = router ? modelRuntime.getModel("router", "auto")! : physical;
  const path = join(dir, "context-settings.json");
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [{ ...defaultPreset(), name: "Limit",
    models: [model.provider + "/" + model.id], compactAt }] }));
  const settingsManager = SettingsManager.inMemory({ compaction });
  const reasons: string[] = [];
  const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, noExtensions: true, noSkills: true,
    extensionFactories: [pi => {
      withLaunchEnv({ XDG_STATE_HOME: join(dir, "state") }, () => { startupControls(pi, path, dir); });
      pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) =>
        ({ compaction: { summary: "Summary", firstKeptEntryId, tokensBefore } }));
      pi.on("session_compact", ({ reason }) => { reasons.push(reason); });
    }] });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd: dir, agentDir: dir, settingsManager, modelRuntime, model, resourceLoader,
    sessionManager: SessionManager.inMemory(dir) });
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: "rpc" });
  session.agent.streamFunction = current => {
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = { role: "assistant", api: current.api, model: current.id, provider: current.provider, timestamp: Date.now(),
      content: [{ type: "text", text: "Done" }], stopReason: "stop", usage: { input: state.input, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: state.input + 1,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    stream.push({ type: "done", reason: "stop", message });
    return stream;
  };
  /** Compactions caused by one prompt whose response reports this much context. */
  const prompt = async (input: number, text = "Offline test") => {
    state.input = input;
    await session.prompt(text);
    return reasons.splice(0);
  };
  return { modelRuntime, state, prompt };
}

test("Pi compacts automatically above the preset limit while Auto-compact is off", async t => {
  const { prompt } = await open(t, 50_000, { enabled: false, keepRecentTokens: 1 });
  assert.deepEqual(await prompt(40_000), []);
  assert.deepEqual(await prompt(60_000), ["threshold"]);
});

test("a virtual model compacts at the limit whatever its declared and routed windows", async t => {
  for (const enabled of [true, false]) for (const contextWindow of [undefined, 50_000, 200_000, 1_000_000]) {
    const { modelRuntime, state, prompt } = await open(t, 120_000, { enabled, keepRecentTokens: 1 }, { contextWindow });
    const sized = (size: number) => modelRuntime.getModels().find(m => m.provider === "openai" && m.contextWindow === size)!;
    const small = sized(128_000), large = sized(1_050_000);
    for (const [from, to] of [[small, small], [small, large], [large, small]]) {
      const label = JSON.stringify({ enabled, contextWindow, from: from.contextWindow, to: to.contextWindow });
      state.physical = from;
      assert.deepEqual(await prompt(118_000), [], label);
      state.physical = to;
      assert.deepEqual(await prompt(119_000), [], label);
      assert.deepEqual(await prompt(121_000), ["threshold"], label);
    }
  }
  // A window no larger than the limit keeps Pi's settings, with a reserve of 16,384 tokens.
  for (const enabled of [true, false]) {
    const { modelRuntime, state, prompt } = await open(t, 200_000, { enabled, keepRecentTokens: 1 }, { contextWindow: 1_000_000 });
    state.physical = modelRuntime.getModels().find(m => m.provider === "openai" && m.contextWindow === 128_000)!;
    assert.deepEqual(await prompt(110_000), []);
    assert.deepEqual(await prompt(113_000), enabled ? ["threshold"] : []);
    if (enabled) continue;
    const small = state.physical;
    state.physical = modelRuntime.getModels().find(m => m.provider === "openai" && m.contextWindow === 1_050_000)!;
    assert.deepEqual(await prompt(130_000), []);
    state.physical = small;
    assert.deepEqual(await prompt(127_000), [], "the route's window is not known in advance");
  }
  // Retention is capped only where the limit applies.
  const manager = SettingsManager.inMemory({ compaction: { keepRecentTokens: 105_000 } });
  const usage = { tokens: 113_000, contextWindow: 128_000, percent: 88 };
  const context = { getContextUsage: () => usage } as ExtensionContext;
  overrideCompaction({ getSettings: () => manager.getSettings() } as ExtensionAPI, context, () => 200_000);
  const kept = () => manager.getCompactionSettings({ provider: "router", id: "auto", api: "pi-virtual" } as any).keepRecentTokens;
  assert.equal(kept(), 105_000);
  usage.contextWindow = 1_000_000;
  assert.equal(kept(), 100_000);
  // Nothing has reported usage yet, so the first request is measured by its text.
  const { prompt } = await open(t, 10_000, { keepRecentTokens: 1 }, {});
  assert.deepEqual(await prompt(9000, "word ".repeat(1000)), []);
  assert.deepEqual(await prompt(9000, "word ".repeat(20_000)), ["threshold"]);
});

test("a preset limit replaces Pi's compaction threshold for its session only", () => {
  const compaction = { enabled: false, reserveTokens: 8000, keepRecentTokens: 20_000 };
  const manager = SettingsManager.inMemory({ compaction }), other = SettingsManager.inMemory({ compaction });
  const model = (contextWindow: number) => ({ provider: "test", id: "model", contextWindow }) as Parameters<typeof manager.getCompactionSettings>[0];
  const context = {} as ExtensionContext; // Only virtual models read it.
  let limit: number | undefined = 200_000;
  const session = overrideCompaction({ getSettings: () => manager.getSettings() } as ExtensionAPI, context, () => limit)!;
  assert.deepEqual(manager.getCompactionSettings(model(1_000_000)), { enabled: true, reserveTokens: 800_000, keepRecentTokens: 20_000 });
  assert.deepEqual(manager.getCompactionSettings(model(200_000)), compaction);
  assert.deepEqual(other.getCompactionSettings(model(1_000_000)), compaction);
  assert.equal(manager.getCompactionEnabled(), false);
  limit = 10_000;
  assert.equal(manager.getCompactionSettings(model(1_000_000)).keepRecentTokens, 5000);
  limit = undefined;
  assert.deepEqual(manager.getCompactionSettings(model(1_000_000)), compaction);
  limit = 200_000;
  // Sessions sharing a manager can't be told apart, and can close in any order.
  const sharing = overrideCompaction({ getSettings: () => manager.getSettings() } as ExtensionAPI, context, () => undefined)!;
  assert.deepEqual(manager.getCompactionSettings(model(1_000_000)), compaction);
  assert.equal(session.limit(), undefined);
  sharing.restore();
  assert.equal(session.limit(), 200_000);
  assert.equal(manager.getCompactionSettings(model(1_000_000)).reserveTokens, 800_000);
  session.restore();
  assert.deepEqual(manager.getCompactionSettings(model(1_000_000)), compaction);
  const sealed = Object.seal(SettingsManager.inMemory({ compaction }));
  assert.equal(overrideCompaction({ getSettings: () => sealed.getSettings() } as ExtensionAPI, context, () => limit), undefined);
});

test("Compact at starts with the current value, keeps a rejected one in the field and clears when empty", async () => {
  const preset = defaultPreset();
  let fields: string[][] = [];
  const enter = (...inputs: (string | undefined)[]) => {
    fields = [];
    return compactAtItem({ ui: { editor: async (...field: string[]) => { fields.push(field); return inputs.shift(); } } } as unknown as ExtensionCommandContext, preset).enter!();
  };
  for (const [input, expected] of [["200k", 200_000], ["150,000", 150_000], [undefined, 150_000]] as const) {
    await enter(input);
    assert.equal(preset.compactAt, expected);
  }
  for (const input of ["9999", "1.5k", "12,5k", "lots"]) {
    await enter(input, undefined);
    assert.equal(fields[0][1], "150k");
    assert.doesNotMatch(fields[0][0], /⚠/);
    assert.match(fields[1][0], /⚠ Enter at least 10,000/);
    assert.equal(fields[1][1], input);
    assert.equal(preset.compactAt, 150_000);
  }
  await enter(" ");
  assert.ok(!Object.hasOwn(preset, "compactAt"));
});
