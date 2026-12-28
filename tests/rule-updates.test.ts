import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { startupControls } from "../src/controls.ts";
import { withLaunchEnv } from "./launch-env.ts";

const status = "⚠ /reload · rule update pending";

test("rule-file edits keep an open session's prompt until reload, compaction or a model change", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-rule-updates-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "models-store.json") });
  // Small windows would compact by themselves between edits.
  const [model, other] = modelRuntime.getModels().filter(m => m.provider === "openai" && m.contextWindow >= 100_000);
  await modelRuntime.setRuntimeApiKey(model.provider, "offline-test");
  const path = join(dir, "context-settings.json");
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [{ name: "Auto", rules: "auto", agents: "auto",
    models: [model, other].map(m => m.provider + "/" + m.id), disabled: [], disabledExtensions: [] }] }));
  await writeFile(join(dir, "AGENTS.md"), "Original global");
  for (const folder of ["model-rules", "model-agents", "project"]) await mkdir(join(dir, folder));
  const rule = (text: string) => writeFile(join(dir, "model-rules/*.md"), text);
  const agents = (text: string) => writeFile(join(dir, "model-agents/*.md"), text);

  // Only the model and its summaries are simulated; Pi builds, diffs and replays the prompt.
  async function open() {
    const cwd = join(dir, "project");
    const settingsManager = SettingsManager.inMemory({ compaction: { keepRecentTokens: 1 } });
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: dir, settingsManager, noExtensions: true, noSkills: true,
      extensionFactories: [pi => {
        withLaunchEnv({ XDG_STATE_HOME: join(dir, "state") }, () => { startupControls(pi, path, dir); });
        pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) =>
          ({ compaction: { summary: "Summary", firstKeptEntryId, tokensBefore } }));
      }] });
    await resourceLoader.reload();
    const { session } = await createAgentSession({ cwd, agentDir: dir, settingsManager, modelRuntime, model, resourceLoader,
      sessionManager: SessionManager.inMemory(cwd) });
    t.after(() => session.dispose());
    const statuses = new Map<string, string | undefined>(), notices: string[] = [];
    await session.bindExtensions({ mode: "rpc", uiContext: {
      setStatus: (key: string, text?: string) => { statuses.set(key, text); },
      notify: (text: string) => { notices.push(text); },
    } as unknown as ExtensionUIContext });
    let sent: Record<string, string> = {}, fail = false;
    session.agent.streamFunction = (current, context) => {
      sent = {};
      for (const message of context.messages) {
        if (message.role === "system") Object.assign(sent, message.sections);
      }
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: "assistant", api: current.api, model: current.id, provider: current.provider, timestamp: Date.now(),
        content: [{ type: "text", text: "Done" }], stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      if (fail) stream.push({ type: "error", reason: "error", error: { ...message, content: [], stopReason: "error", errorMessage: "Unauthorized" } });
      else stream.push({ type: "done", reason: "stop", message });
      return stream;
    };
    return { session, notices, pending: () => statuses.get("pi-context-rules"), async prompt(failing = false) {
      fail = failing;
      await session.prompt("Offline rule test");
      return structuredClone(sent);
    } };
  }
  const shows = (sent: Record<string, string>, version: string) => {
    assert.match(sent.rules, new RegExp(`- Rule ${version}\\n`));
    assert.match(sent.project_context, new RegExp(`Global ${version}\\n`));
    assert.doesNotMatch(sent.project_context, /Original/);
  };
  const edit = async (version: string) => { await rule("- Rule " + version); await agents("Global " + version); };

  // A failed first request caches nothing, so a retry uses the edited files.
  await edit("failed");
  const app = await open();
  shows(await app.prompt(true), "failed");
  await edit("v0");
  let current = await app.prompt();
  shows(current, "v0");
  assert.equal(app.pending(), undefined);

  const applyPoints: [string, () => Promise<unknown>][] = [
    ["reload", () => app.session.reload()],
    ["compaction", () => app.session.compact()],
    ["model change", () => app.session.setModel(other)],
  ];
  for (const [index, [name, apply]] of applyPoints.entries()) {
    const version = "v" + (index + 1);
    // Either kind of file alone is enough to leave an update pending.
    await rule("- Rule " + version);
    assert.deepEqual(await app.prompt(), current, name);
    assert.equal(app.pending(), status);
    await rule("- Rule v" + index);
    assert.deepEqual(await app.prompt(), current, name);
    assert.equal(app.pending(), undefined, "a reverted edit is no longer pending");
    await agents("Global " + version);
    assert.deepEqual(await app.prompt(), current, name);
    assert.equal(app.pending(), status);
    await edit(version);
    assert.deepEqual(await app.prompt(), current, name);

    shows(await (await open()).prompt(), version);
    await apply();
    current = await app.prompt();
    shows(current, version);
    assert.equal(app.pending(), undefined, name);
  }

  await rule("Invalid");
  assert.deepEqual(await app.prompt(), current);
  assert.equal(app.pending(), status);
  assert.match(app.notices.at(-1)!, /Pending rule update: Rule files not applied/);
  await app.session.compact();
  assert.doesNotMatch((await app.prompt()).rules, /- Rule/);
  assert.equal(app.pending(), undefined);
  assert.match(app.notices.at(-1)!, /^pi-context: Rule files not applied/);
});
