import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { startupControls } from "../src/controls.ts";
import { withLaunchEnv } from "./launch-env.ts";

test("Pi executes the preset limit, preserves first-line options and rejects misplaced directives", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-codemode-runtime-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "models-store.json") });
  const model = modelRuntime.getModels().find(m => m.provider === "openai")!;
  await modelRuntime.setRuntimeApiKey(model.provider, "offline-test");
  const path = join(dir, "context-settings.json");
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], bundledModels: { minimal: [model.provider + "/" + model.id] } }));
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager,
    noExtensions: true, noSkills: true, noContextFiles: true, additionalExtensionPaths: ["builtin:codemode"],
    extensionFactories: [{ name: "codemode", builtin: true, factory: createCodemodeExtension() },
      pi => withLaunchEnv({ XDG_STATE_HOME: join(dir, "state") }, () => { startupControls(pi, path, dir); })],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd: dir, agentDir: dir, settingsManager, modelRuntime, model,
    resourceLoader, sessionManager: SessionManager.inMemory(dir), tools: ["codemode"] });
  t.after(() => session.dispose());

  // Only the model is simulated. Pi validates and runs each call through its normal tool pipeline.
  const script = 'return "x".repeat(16000)';
  const scripts = [script, '  // @options: {"timeout_ms":30000}\r\n' + script,
    '\t// @options: {"max_output_tokens":4000}\n' + script, '//@options: {"max_output_tokens":4000}\n' + script,
    '\n// @options: {"max_output_tokens":4000}\n' + script];
  let index = 0;
  session.agent.streamFunction = () => {
    const stream = createAssistantMessageEventStream();
    const code = scripts[index++];
    const message: AssistantMessage = { role: "assistant", api: model.api, model: model.id, provider: model.provider, timestamp: Date.now(),
      content: code ? [{ type: "toolCall", name: "codemode", id: "call" + index, arguments: { code } }] : [{ type: "text", text: "Done" }],
      stopReason: code ? "toolUse" : "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    stream.push({ type: "done", reason: code ? "toolUse" : "stop", message });
    return stream;
  };
  await session.bindExtensions({});
  await session.prompt("Offline Codemode test");
  const results = session.messages.filter(m => m.role === "toolResult");
  for (const result of results) {
    const file = (result.details as { fullOutputPath?: string } | undefined)?.fullOutputPath;
    if (file) t.after(() => rm(file, { force: true }));
  }
  const text = results.map(m => m.content.map(c => c.type === "text" ? c.text : "").join(""));
  assert.equal(results.length, scripts.length);
  for (const i of [0, 1, 3]) {
    assert.match(text[i], /1000 tokens truncated/);
    const file = (results[i].details as { fullOutputPath: string }).fullOutputPath;
    assert.equal(await readFile(file, "utf8"), "x".repeat(16000));
  }
  assert.ok(text[2].includes("x".repeat(16000)));
  assert.ok(results[4].isError);
  assert.match(text[4], /first line/);
});
