import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { homedir, tmpdir } from "node:os";
import { createEventBus, createCodemodeExtension, createReadToolDefinition, FooterComponent, initTheme, SessionManager, SettingsManager, type AgentSession, type ExtensionAPI, type ExtensionCommandContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import contextInspector from "../src/index.ts";
import { createFooter } from "../src/footer.ts";
import { instructionLibrary } from "../src/instructions.ts";
import { parse } from "yaml";
import { normalize } from "../src/normalize.ts";
import { stripVTControlCharacters } from "node:util";
import { Container, deleteKittyImage, getKeybindings, setCapabilities, ScrollView, stripTerminalSequences, TuiAltScreen, TuiMainScreen, visibleWidth, VStack, type Component, type Terminal, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { branches, filterStartup, flatten, type StartupMessage } from "../src/startup.ts";
import { readCatalog, saveCatalog } from "../src/catalog.ts";
import { launchToolNames, loadPreferences, savePreferences } from "../src/preferences.ts";
import { currentLoadout } from "../src/reload.ts";
import { analyse, removalRequest } from "../src/provenance.ts";
import { withLaunchEnv } from "./launch-env.ts";

initTheme("dark");
const textTerminal = { images: null, trueColor: true, hyperlinks: true };
test.beforeEach(() => setCapabilities(textTerminal));
const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s };

function setup(agentDir = join(tmpdir(), `pi-context-settings-${Math.random()}`), previous: any[] = [],
  launch?: { PI_CONTEXT_PRESET?: string; PI_CONTEXT_FINGERPRINT?: string; PI_REVIEW_WORKER?: string }) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  let command!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  const renderers = new Map<string, any>();
  const settings: ReturnType<ExtensionAPI["getSettings"]> = { quietStartup: false };
  const commands: { name: string; source: string }[] = [];
  const tools: { name: string; description: string; sourceInfo: { path: string }; exposure?: string; promptGuidelines?: string[] }[] = [];
  const entries: Array<{ type: string; data: any }> = [...previous];
  const menus: string[] = [];
  const notices: string[] = [];
  const prefills: string[] = [];
  let folder: string | undefined;
  let bar: any;
  const editorSlot = new Container();
  const footer = new Container();
  let footerWidget: { dispose?(): void } | undefined;
  const statuses = new Map<string, string>();
  let whileOpen: (() => void) | undefined;
  const previewKeys: string[] = [];
  const requests: string[] = [];
  let confirm = true;
  const events = createEventBus();
  const pi = {
    events,
    on(name: string, handler: (event: any, ctx: any) => unknown) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    getActiveTools: () => tools.map(tool => tool.name), getAllTools: () => tools, getCommands: () => commands,
    getSettings: () => settings,
    sendUserMessage: (text: string, options?: { expandPromptTemplates?: boolean }) => {
      if (text.startsWith("/")) assert.equal(options?.expandPromptTemplates, true);
      requests.push(text);
    },
    registerCommand(name: string, spec: { handler: typeof command }) { assert.equal(name, "pi-context"); command = spec.handler; },
    registerEntryRenderer(type: string, value: any) { renderers.set(type, value); },
    appendEntry(type: string, data: { paths: string[] }) { entries.push({ type, data }); },
  } as unknown as ExtensionAPI;
  withLaunchEnv({ PI_CODING_AGENT_DIR: agentDir, XDG_STATE_HOME: join(agentDir, "state"), ...launch }, () => contextInspector(pi));
  const ctx = {
    mode: "tui", cwd: tmpdir(), model: { provider: "test", id: "model" },
    isIdle: () => true,
    isProjectTrusted: () => false,
    getSystemPrompt: () => "Startup rules\n",
    getSystemPromptOptions: () => ({ cwd: tmpdir() }),
    getContextUsage: () => undefined,
    sessionManager: { getSessionId: () => "session", buildSessionProjection: () => ({ messages: [] }), getLeafId: () => String(entries.length), getBranch: () => entries.map(({ type, data }) => ({ type: "custom", customType: type, data })), getEntries: () => [] },
    ui: {
      theme: { fg: (_color: string, text: string) => text },
      setStatus(key: string, text?: string) {
        if (text === undefined) statuses.delete(key);
        else statuses.set(key, text);
      },
      async confirm() { return confirm; },
      async select(_prompt: string, choices: string[]) {
        if (choices[0] === "Cancel" || choices[0] === "Keep editing") return choices[confirm ? 1 : 0];
        return choices[0];
      },
      async editor(_title: string, prefill: string) { prefills.push(prefill); return folder; },
      notify(message: string) { notices.push(message); },
      setWidget(key: string, factory: any) {
        if (key === "pi-context-footer") {
          footerWidget?.dispose?.();
          footerWidget = factory?.({ children: [editorSlot, new Container(), footer] }, theme);
        } else bar = factory?.({ requestRender() {} }, theme);
      },
      async custom(factory: any) {
        let closed = false;
        let result: (() => void) | undefined;
        const menu = factory({ requestRender() {}, terminal: { rows: 40, columns: 160 } }, theme, getKeybindings(), (value: () => void) => { closed = true; result = value; });
        while (!closed) {
          for (const width of [120, 48, 24]) {
            assert.ok(menu.render(width).every((line: string) => visibleWidth(line) <= width));
          }
          menus.push(stripVTControlCharacters(menu.render(160).join("\n")));
          if (whileOpen && menus.at(-1)!.includes("[Capture]")) {
            whileOpen();
            whileOpen = undefined;
            menus.push(stripVTControlCharacters(menu.render(160).join("\n")));
          }
          menu.handleInput(previewKeys.shift() ?? "\x1b");
        }
        return result;
      },
    },
  } as unknown as ExtensionCommandContext;
  return {
    pi, events, ctx, menus, notices, prefills, requests, statuses, settings, commands, tools, editorSlot, footer,
    bar: (width = 160) => bar && stripVTControlCharacters(bar.render(width)[0]) as string | undefined,
    whileOpen: (action: () => void) => { whileOpen = action; },
    click: (x: number) => bar.handleMouse({ type: "click", button: "left", x, y: 0 }),
    sessionEntries: entries,
    get entries() { return entries.filter((entry) => entry.type !== "context-controls"); },
    launch(preset: string, model = "test/model") {
      let result: Promise<{ fingerprint: string } | undefined> | undefined;
      events.emit("pi-context:launch-v2", { preset, model, cwd: agentDir, reply(value: typeof result) { result = value; } });
      assert.ok(result instanceof Promise);
      return result;
    },
    /** Esc visits Presets before closing, so the last menu is rarely the tab under test. */
    lastView: (tab: string) => menus.findLast(menu => menu.includes(`[${tab}]`))!,
    previewKeys: (...keys: string[]) => previewKeys.push(...keys),
    confirm: (value: boolean) => { confirm = value; },
    choose: (...choices: Array<number | undefined>) => {
      previewKeys.push("\x1b[Z", "\x1b[Z", "\x1b[Z"); // Presets → Settings → Live → Capture
      for (const choice of choices) {
        if (choice === undefined) break;
        previewKeys.push("\x1b[H", ...Array(choice).fill("\x1b[B"), "\r");
      }
    },
    folder: (value: string | undefined) => { folder = value; },
    emit: async (name: string, event = {}) => {
      let result: any;
      for (const handler of handlers.get(name) ?? []) result = await handler(event, ctx) ?? result;
      return result;
    },
    command: (args = "") => command(args, ctx),
    savedText: () => entries.map((entry, i) => renderers.get(entry.type)?.({ id: String(i + 1), data: entry.data }, {}, theme)?.render(200).join("\n")).join("\n"),
  };
}

test("one interactive startup entry uses the assigned preset and late tool registrations, not raw context", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-breakdown-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const disabled = branches([{ role: "system", content: "Startup rules\n" }]).map(node => node.exclusion);
  const preset = { name: "Lean", models: ["test/model"], disabled, rules: "auto", agents: "auto", disabledExtensions: ["/private/skip.ts"] };
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  const app = setup(dir);
  await app.emit("session_start", { reason: "startup" });
  app.tools.push({ name: "included", description: "secret", sourceInfo: { path: "/private/demo/index.ts" } },
    { name: "excluded", description: "secret", sourceInfo: { path: "/private/skip.ts" } });
  await app.emit("resources_discover");
  await app.emit("resources_discover");
  assert.equal(app.entries.length, 1);
  const { type, data } = app.entries[0];
  assert.equal(type, "pi-context:breakdown");
  assert.equal(data, undefined);
  const table = app.savedText();
  const chars = JSON.stringify({ name: "included", description: "secret" }).length;
  assert.match(table, /Startup.*Lean/);
  assert.ok(table.includes("≈ " + Math.ceil(chars / 4) + " tokens"));
  assert.match(table, /demo \(1\)/);
  assert.match(table, /Prompt context +≈ 0/);
  assert.match(table, /\/pi-context then Enter to reload +Preset estimate · reload extensions/);
  assert.doesNotMatch(table, /skip|private|secret|Startup rules/);
});

async function exportedStartup(app: ReturnType<typeof setup>, output: string, name?: string) {
  await app.command(name ? "export " + name : "export");
  const notice = app.notices.at(-1)!;
  const file = (await readdir(output)).find(file => notice.includes(file));
  assert.ok(file && /-startup-.*\.normalized\.yml$/.test(file), notice);
  const view = parse(await readFile(join(output, file), "utf8"));
  assert.equal(view.format, "pi-context-normalized-v1");
  assert.equal(view.request.preset, name ?? "Default");
  return view.request;
}

test("earlier conditional guidance follows tool selection without replaying hooks or removing examples", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-context-conditional-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = setup(dir);
  const output = join(dir, "output");
  const tool = { name: "bash", description: "Run", sourceInfo: { path: "builtin:bash" }, exposure: "hidden" };
  const content = "Use the CLI";
  const hint = "<hint>\n" + content + "\n</hint>";
  const customPrompt = "Example:\n" + hint;
  const base = customPrompt + "\n\n<cwd>\n/project\n</cwd>";
  app.ctx.getSystemPrompt = () => base;
  app.ctx.getSystemPromptOptions = () => ({ cwd: "/project", customPrompt });
  app.events.on("system-prompt:preview-v1", data => {
    const { selectedTools, reply } = data as { selectedTools: string[]; reply(value: unknown): void };
    if (selectedTools.includes("bash")) reply({ path: "/demo.ts", section: "hint", content });
  });
  app.tools.push(tool);
  await app.emit("session_start");
  app.folder(output);
  app.choose(2);
  await app.command();
  const options = { selectedTools: ["bash"], customPrompt, sections: { hint: content } };
  await app.emit("before_agent_start", { systemPrompt: base + "\n\n" + hint, systemPromptOptions: options });
  assert.deepEqual(options.sections, { hint: content });
  assert.ok(!Object.isFrozen(options.selectedTools));
  for (const on of [true, false, true]) {
    app.tools.length = 0;
    if (on) app.tools.push(tool);
    const expected = on ? base + "\n\n" + hint : base;
    const index = app.menus.length;
    app.previewKeys("\r");
    await app.command();
    assert.ok(app.menus[index + 1].includes("≈ " + Math.ceil(expected.length / 4) + " tokens"));
    assert.deepEqual((await exportedStartup(app, output)).messages[0].content, normalize(expected));
  }
  assert.deepEqual(app.requests, []);
});

test("forced Startup restores only the system message in either order and keeps private details out of exports", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-context-forced-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const forced = "Drop\nForced instructions";
  const system = { role: "system", content: "", sections: { preamble: "Structured original" }, timestamp: 2 };
  const custom = { role: "custom", customType: "note", content: "Original note", details: "Private", timestamp: 1 };
  const user = { role: "user", content: "Private history" };
  const disabled = [branches([{ role: "system", content: forced }])[0].children[0].exclusion];
  const preset = { name: "Lean", models: ["test/model"], rules: [], agents: "original", disabledExtensions: [], disabled };
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  for (const prefix of [[custom, system], [system, custom]]) {
    const app = setup(dir);
    await app.emit("session_start");
    const systemPromptOptions = { forceSystemPrompt: forced };
    await app.emit("before_agent_start", { systemPrompt: forced, systemPromptOptions });
    assert.equal(systemPromptOptions.forceSystemPrompt, "Forced instructions");
    const messages = [...prefix, user, custom];
    assert.deepEqual((await app.emit("context_with_system", { messages })).messages, messages);
    const logged = await changeLog(dir);
    assert.deepEqual(logged.changes, [{ part: "base prompt", added: ["Forced instructions"], removed: [] }]);
    const snapshot = app.entries.find(entry => entry.type === "context-startup")!;
    assert.deepEqual(snapshot.data, prefix.map(entry => entry === custom ? custom : { role: "system", content: forced, timestamp: 2 }));
    // Snapshots saved by older versions could also hold the conversation.
    const resumed = setup(dir, [{ ...snapshot, data: [...snapshot.data,
      { role: "compactionSummary", summary: "Private" }, { ...custom, content: "Later note" }] }]);
    resumed.ctx.getSystemPromptOptions = () => ({ cwd: dir, forceSystemPrompt: forced });
    await resumed.emit("session_start", { reason: "resume" });
    for (const session of [app, resumed]) {
      const output = join(dir, "output");
      session.folder(output);
      session.choose(2);
      await session.command();
      assert.deepEqual((await exportedStartup(session, output)).messages, [
        { role: "system", content: forced, toolsAdded: [] },
        { role: "custom", customType: "note", content: "Original note", timestamp: 1 },
      ]);
    }
  }
});

test("extension section previews count once at startup and never enter the request or snapshot", async () => {
  const app = setup();
  const base = "Base\n\n<tools>\n- bash: Run\n</tools>";
  app.ctx.getSystemPrompt = () => base;
  app.tools.push({ name: "bash", description: "Run", sourceInfo: { path: "builtin:bash" }, exposure: "hidden" });
  const content = "Delegate via <session-dir>/cli";
  const projected = base + "\n\n<child_cli>\n" + content + "\n</child_cli>";
  app.events.on("system-prompt:preview-v1", data => {
    const { selectedTools, reply } = data as { selectedTools: string[]; reply: (entry: unknown) => void };
    if (selectedTools.includes("bash")) reply({ path: "/extensions/pi-child/index.ts", section: "child_cli", content });
    queueMicrotask(() => reply({ path: "/async.ts", section: "late", content: "Too late" }));
  });
  await app.emit("session_start", { reason: "startup" });
  await app.emit("resources_discover");
  const table = app.savedText();
  assert.match(table, /pi-child/);
  assert.doesNotMatch(table, /Delegate|session-dir|async/);
  const tokens = "≈ " + Math.ceil(projected.length / 4) + " tokens";
  assert.ok(table.includes(tokens), table);
  app.previewKeys("\r");
  await app.command();
  assert.match(app.menus[1], /pi-child · child_cli/);
  assert.ok(app.menus[1].includes(tokens), app.menus[1]);

  // The extension can run before pi-context. Its earlier contribution must
  // not be appended twice, and the snapshot must keep the real path.
  const actual = projected.replace("<session-dir>", "/tmp/session");
  const systemPromptOptions = { sections: { child_cli: content.replace("<session-dir>", "/tmp/session") } };
  await app.emit("before_agent_start", { systemPrompt: actual, systemPromptOptions });
  const messages = [{ role: "system", content: actual }, { role: "user", content: "Go" }];
  assert.deepEqual((await app.emit("context_with_system", { messages })).messages, messages);
  assert.deepEqual(app.entries.find(e => e.type === "context-startup")!.data, messages.slice(0, 1));
  const next = app.menus.length;
  app.previewKeys("\r");
  await app.command();
  const startup = app.menus[next + 1];
  assert.ok(startup.includes(tokens), startup);

  const forced = "Custom\n\n" + content;
  await app.emit("before_agent_start", { systemPrompt: forced, systemPromptOptions: { forceSystemPrompt: forced } });
  const index = app.menus.length;
  app.previewKeys("\r");
  await app.command();
  assert.ok(app.menus[index + 1].includes("≈ " + Math.ceil(forced.length / 4) + " tokens"));
});

test("Startup counts an extension guideline or custom section once, including earlier hooks", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-context-guidelines-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "pi-review/src/index.ts");
  const rule = "Review: node 'client' '<session-dir>/cli'";
  const defaults = "- Be concise in your responses\n- Show file paths clearly when working with files";
  for (const custom of [false, true]) {
    const base = (custom ? "Custom" : "<tools>\n</tools>\n\n<rules>\n- Keep\n" + defaults + "\n</rules>\n\n<docs>\n</docs>") +
      "\n\n<cwd>\n/project\n</cwd>";
    const projected = custom ? base + "\n\n<pi_review>\n" + rule + "\n</pi_review>" :
      base.replace(defaults, "- " + rule + "\n" + defaults);
    for (const disabled of [false, true]) {
      const preset = { name: "Lean", models: ["test/model"], disabled: [], agents: "original", rules: [],
        disabledExtensions: disabled ? [path] : [] };
      await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
      const app = setup(dir);
      app.ctx.getSystemPrompt = () => disabled ? projected : base;
      app.ctx.getSystemPromptOptions = () => ({ cwd: dir, customPrompt: custom ? "Custom" : undefined });
      app.events.on("system-prompt:preview-v1", data => {
        const { customPrompt, reply } = data as { customPrompt: boolean; reply(value: unknown): void };
        reply(customPrompt ? { path, section: "pi_review", content: rule } : { path, promptGuidelines: [rule, rule] });
      });
      await app.emit("session_start", { reason: "startup" });
      await app.emit("resources_discover");
      const tokens = "≈ " + Math.ceil((disabled ? base : projected).length / 4) + " tokens";
      const table = app.savedText();
      assert.equal(table.includes("pi-review"), !disabled, table);
      assert.ok(table.includes(tokens), table);
      await app.emit("before_agent_start", { systemPrompt: projected, systemPromptOptions: {} });
      // A pending reload comes first.
      app.previewKeys(...(disabled ? ["\x1b[B", "\x1b[B"] : []), "\r");
      await app.command();
      assert.ok(app.lastView("Startup").includes(tokens), app.lastView("Startup"));
    }
  }
});

test("disabling a guideline provider keeps identical preset and tool rules", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-context-shared-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "skip.ts");
  const preset = { name: "Lean", models: ["test/model"], disabled: [], agents: "original", rules: [],
    bundledRules: ["development/smallest-correct-change"], disabledExtensions: [path] };
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  const app = setup(dir);
  const rule = "Make the smallest correct change. Preserve unrelated work.";
  const base = "<tools>\n</tools>\n\n<rules>\n- Tool guidance\n</rules>\n\n<docs>\n</docs>";
  app.ctx.getSystemPrompt = () => base;
  app.tools.push({ name: "test", description: "Test", sourceInfo: { path: "/test.ts" }, exposure: "hidden",
    promptGuidelines: ["Tool guidance"] });
  app.events.on("system-prompt:preview-v1", data => (data as { reply(value: unknown): void }).reply({
    path, promptGuidelines: ["Tool guidance", rule],
  }));
  await app.emit("session_start", { reason: "startup" });
  await app.emit("resources_discover");
  const expected = base.replace("</rules>", "- " + rule + "\n</rules>");
  const table = app.savedText();
  assert.ok(table.includes("≈ " + Math.ceil(expected.length / 4) + " tokens"), table);
  assert.doesNotMatch(table, /skip/);
});

test("structured overrides bypass previews even before the first request", async () => {
  const app = setup();
  const forced = "Forced instructions";
  app.ctx.getSystemPromptOptions = () => ({ cwd: tmpdir(), forceSystemPrompt: forced });
  app.events.on("system-prompt:preview-v1", data => (data as { reply(value: unknown): void }).reply({
    path: "/demo.ts", section: "hint", content: "Not in a forced prompt",
  }));
  await app.emit("session_start", { reason: "startup" });
  await app.emit("resources_discover");
  const table = app.savedText();
  assert.ok(table.includes("≈ " + Math.ceil(forced.length / 4) + " tokens"), table);
  assert.doesNotMatch(table, /demo/);
});

test("preview ownership and deduplication survive headings and ambiguous project fences", async () => {
  for (const prefix of ["Custom\n\n# Style\nBe brief", "<project_context>\n```\n</project_context>"]) {
    const app = setup();
    const base = prefix + "\n\n<cwd>\n/project\n</cwd>";
    const prompt = base + "\n\n<hint>\nUse the CLI\n</hint>";
    app.ctx.getSystemPrompt = () => prompt;
    app.events.on("system-prompt:preview-v1", data => (data as { reply(value: unknown): void }).reply({
      path: "/demo.ts", section: "hint", content: "Use the CLI",
    }));
    await app.emit("session_start", { reason: "startup" });
    await app.emit("resources_discover");
    const table = app.savedText();
    assert.ok(table.includes("≈ " + Math.ceil(prompt.length / 4) + " tokens"), table);
    assert.match(table, /demo/);
    app.previewKeys("\r", "\r");
    await app.command();
    assert.match(app.menus[2], /demo · hint/);
  }
});

test("preview providers respect extension filters and leave nested source examples alone", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-context-previews-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = setup(dir);
  const skip = join(dir, "skip.ts"), keep = join(dir, "keep.ts");
  const preset = { name: "Lean", models: ["test/model"], disabled: [], agents: "original", rules: [], disabledExtensions: [skip] };
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  const base = "Base\n\n<project_context>\n<extra>\nExample\n</extra>\n</project_context>";
  app.ctx.getSystemPrompt = () => base + "\n\n<extra>\nEarlier hook\n</extra>";
  for (const value of [{ path: skip, section: "extra", content: "Disabled" },
    { path: keep, section: "hint", content: "Enabled" }, { path: keep, section: "project_context", content: "Reserved" }]) {
    app.events.on("system-prompt:preview-v1", data => (data as { reply(value: unknown): void }).reply(value));
  }
  await app.emit("session_start", { reason: "startup" });
  await app.emit("resources_discover");
  const expected = base + "\n\n<hint>\nEnabled\n</hint>";
  const table = app.savedText();
  assert.ok(table.includes("≈ " + Math.ceil(expected.length / 4) + " tokens"), table);
  assert.match(table, /keep/);
  assert.doesNotMatch(table, /skip/);
});

test("the first render includes newly discovered skills, then freezes the table and ignores old markers", async () => {
  const app = setup(undefined, [{ type: "pi-context:breakdown" }]);
  await app.emit("session_start", { reason: "startup" });
  await app.emit("resources_discover");
  const prompt = "Base\n<skills>\nDynamic resource\n</skills>";
  app.ctx.getSystemPrompt = () => prompt;
  const table = app.savedText();
  assert.equal(table.match(/Startup/g)?.length, 1);
  assert.ok(table.includes("≈ " + Math.ceil(prompt.length / 4) + " tokens"));
  assert.match(table, /Skills/);
  app.ctx.getSystemPrompt = () => "Changed";
  assert.equal(app.savedText(), table);
  await app.emit("session_start", { reason: "reload" });
  assert.doesNotMatch(app.savedText(), /Startup/);
});

test("startup table stays out of replacement sessions, quiet startup and non-TUI runs", async () => {
  for (const reason of ["new", "reload", "fork", "resume", "quiet", "rpc", "print", "json"]) {
    const app = setup();
    app.settings.quietStartup = reason === "quiet";
    if (["rpc", "print", "json"].includes(reason)) Object.assign(app.ctx, { mode: reason });
    await app.emit("session_start", { reason: ["new", "reload", "fork", "resume"].includes(reason) ? reason : "startup" });
    await app.emit("resources_discover", { reason: "startup" });
    assert.deepEqual(app.entries, [], reason);
  }
});

// In single-model fixtures, count from the end so adding bundles doesn't move these targets.
const fromEnd = (rows: number) => ["\x1b[F", ...Array<string>(rows).fill("\x1b[A"), "\r"];
const assignModelKeys = fromEnd(0);
const currentModelKeys = fromEnd(1);
const newPresetKeys = fromEnd(2);

test("Enter and Space cycle PR policy, update the preview and save only the chosen variant", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-variants-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const preset = { name: "Policy", models: ["test/model"], agents: "original", rules: [], knownBundledRules: [], disabled: [], disabledExtensions: [] };
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  const app = setup(dir);
  await app.emit("session_start");
  const down = "\x1b[B";
  app.previewKeys("\r", "\t", ...Array(4).fill(down), "\r", ...Array(7).fill(down),
    "\r", "\r", " ", "\r", " ", "\r", " ", "\x13");
  await app.command();
  const views = app.menus.filter(menu => /› +Merge PRs/.test(menu));
  const [fresh, acknowledged, never, approval, automatic, off] = views;
  assert.match(fresh, /Merge PRs +(\d+|—) +\d+ +○ New/);
  assert.match(fresh, /Enter mark off +1–3 choose/);
  assert.match(acknowledged, /Merge PRs +(\d+|—) +\d+ +○ Off/);
  assert.match(never, /› +Merge PRs +(\d+|—) +\d+ +Never/);
  assert.match(never, /Enter cycle +1–3 choose +0 turn off/);
  assert.match(approval, /› +Merge PRs +(\d+|—) +\d+ +Explicit approval/);
  assert.match(automatic, /› +Merge PRs +(\d+|—) +\d+ +Automatic after review and CI/);
  assert.match(off, /Merge PRs +(\d+|—) +\d+ +○ Off/);
  for (const view of [fresh, acknowledged, never, approval, automatic, off]) {
    assert.match(view, /│  1\. Never merge PRs\.\n.*│  2\. Never merge PRs unless explicitly approved by the user\./);
  }
  const [saved] = (await loadPreferences(path)).presets!;
  assert.ok("agents" in saved);
  assert.deepEqual(saved.bundledRules, ["git/merge-prs/approval"]);

  // A number reaches a stricter choice without passing the automatic one.
  const prompts: string[] = [];
  app.ctx.ui.select = async (prompt, choices) => { prompts.push(prompt); return choices.includes("Cancel") ? "Cancel" : "Discard changes"; };
  const start = app.menus.length;
  app.previewKeys("\r", "\t", ...Array(4).fill(down), "\r", ...Array(7).fill(down), "1", "4", "3", "0", "\x1b", "\x1b");
  await app.command();
  const states = app.menus.slice(start).filter(menu => /› +Merge PRs/.test(menu)).map(menu => /› +Merge PRs +\S+ +\d+ +(.*?) +│/.exec(menu)![1]);
  assert.deepEqual(states, ["Explicit approval", "Never", "Never", "Never", "○ Off"]);
  assert.equal(prompts.filter(prompt => prompt.startsWith("Enable automatic Git actions")).length, 1);
});

test("group toggles skip New rules and save only individually acknowledged choices", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bundled-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = setup(dir);
  const base = "<tools>\n</tools>\n\n<rules>\n- Base\n</rules>\n\n<docs>\n</docs>";
  const settings = join(dir, "context-settings.json");
  const preset = { name: "Minimal", models: [], agents: "original", rules: [], knownBundledRules: [], disabled: [], disabledExtensions: [] };
  await writeFile(settings, JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  app.ctx.getSystemPrompt = () => base;
  await app.emit("session_start");
  const down = "\x1b[B", up = "\x1b[A";
  // Try the untouched group and read the second rule. Only activate the first rule.
  app.previewKeys("\x1b[H", down, "\r", "\t", " ", "\r", down, down, "v", "\x1b", up,
    " ", up, " ", " ", down, "\r", "p", "\x13");
  await app.command();
  const screens = app.menus.join("\n");
  const total = instructionLibrary().groups.find(group => group.id === "development")!.rules.length;
  assert.match(screens, new RegExp(`▸ Development +· +${total} new +— +\\d+ +0/${total}\\b`));
  assert.match(screens, /Smallest correct change +— +16 +○ New/);
  assert.match(screens, /Visual drafts +(\d+|—) +\d+ +○ New/);
  assert.match(screens, /Prefer icons +(\d+|—) +\d+ +○ New/);
  assert.match(screens, /Consider generic solutions +(\d+|—) +\d+ +○ New/);
  assert.match(screens, /Remove unnecessary code +(\d+|—) +\d+ +○ New/);
  const expanded = `▾ Development +· +${total - 1} new +(\\d+|—) +\\d+ +`;
  assert.match(screens, new RegExp(`${expanded}0/${total}.*\\n +› +Smallest correct change +— +16 +○ Off`));
  assert.match(screens, new RegExp(`› +${expanded}1/${total}\\b`));
  assert.match(screens, new RegExp(`${expanded}1/${total}.*\\n +› +Smallest correct change +16 +16 +Full`));
  assert.doesNotMatch(screens, /Inspect the implementation +(\d+|—) +\d+ +(○ Off|● On)/);
  assert.match(screens, /Make the smallest correct change\. Preserve unrelated work\./);
  const [saved] = (await loadPreferences(settings)).presets!;
  assert.ok("agents" in saved);
  assert.deepEqual(saved.bundledRules, ["development/smallest-correct-change"]);
  assert.deepEqual(saved.knownBundledRules, ["development/smallest-correct-change"]);
  assert.deepEqual(saved.rules, []);
  assert.equal(saved.agents, "original");
  const options = () => ({ promptGuidelines: [], contextFiles: [] });
  const unchanged = options();
  await app.emit("before_agent_start", { systemPrompt: base, systemPromptOptions: unchanged });
  assert.deepEqual(unchanged, options());
  app.ctx.ui.select = async () => "Minimal";
  app.previewKeys(...currentModelKeys);
  await app.command();
  const resumed = setup(dir);
  resumed.ctx.getSystemPrompt = () => base;
  await resumed.emit("session_start");
  const run = options();
  await resumed.emit("before_agent_start", { systemPrompt: base, systemPromptOptions: run });
  assert.deepEqual(run.promptGuidelines, ["Make the smallest correct change. Preserve unrelated work."]);
  assert.deepEqual(run.contextFiles, []);
  resumed.previewKeys("\r", "\t", "\r", down, " ", "\x1b", "\x1b");
  await resumed.command();
  assert.ok(resumed.menus.some(screen => /Smallest correct change +16 +16 +Full/.test(screen) &&
    /Inspect the implementation +— +\d+ +○ New/.test(screen) && /Reasoning +· +4 new/.test(screen)));
  assert.deepEqual((await loadPreferences(settings)).presets![0], { ...saved, models: ["test/model"] });
});

test("Default ignores matching instructions and legacy exclusions after unassignment", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-recount-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "model-rules"));
  await mkdir(join(dir, "model-agents"));
  await writeFile(join(dir, "model-rules/model.md"), "- Extra");
  await writeFile(join(dir, "model-agents/model.md"), "Instead\nMore");
  const base = '<tools>\n</tools>\n\n<rules>\n- Base\n</rules>\n\n<docs>\n</docs>\n' +
    `<project_instructions path="${join(dir, "AGENTS.md")}">\nOriginal\nMore\n</project_instructions>`;
  const projected = base.replace("- Base", "- Base\n- Extra").replace("Original", "Instead");
  const messages = [{ role: "system", content: base }];
  const disabled = branches(messages).map(node => node.exclusion);
  const preset = { name: "Auto", models: ["test/model"], rules: "auto", agents: "auto", disabled: [], disabledExtensions: [] };
  const path = join(dir, "context-settings.json");
  await writeFile(path, JSON.stringify({ version: 1, disabled, presets: [preset] }));
  const app = setup(dir);
  app.ctx.getSystemPrompt = () => base;
  const options = () => ({ cwd: dir, contextFiles: [{ path: join(dir, "AGENTS.md"), content: "Original\nMore" }], promptGuidelines: [] });
  app.ctx.getSystemPromptOptions = options;
  await app.emit("session_start");
  const run = options();
  await app.emit("before_agent_start", { systemPrompt: base, systemPromptOptions: run });
  assert.deepEqual(run.promptGuidelines, ["Extra"]);
  assert.equal(run.contextFiles[0].content, "Instead\nMore");
  await app.emit("context_with_system", { messages: [{ role: "system", content: projected }] });
  // Pi may still expose the last turn's rendered prompt after unassignment.
  app.ctx.getSystemPrompt = () => projected;
  app.ctx.ui.select = async () => "Default";
  app.previewKeys(...currentModelKeys);
  await app.command();
  assert.equal(otherFields(app.statuses.get("pi-context")), undefined);
  app.previewKeys("p", "\r", "\t", "\x1b[B");
  await app.command();
  const [preview, startup, rules, global] = app.menus.slice(-5, -1);
  assert.match(preview, /0 exclusions/);
  assert.match(preview, /Rule files: none/);
  assert.match(preview, /Global AGENTS.md: original/);
  assert.ok(startup.includes("≈ " + Math.ceil(base.length / 4) + " tokens"));
  assert.doesNotMatch(startup, /Instead|Extra/);
  assert.match(rules, /Additional rule files +None/);
  assert.match(global, /Global AGENTS.md +original/);
  assert.match(global, /Original/);
  const actual = options();
  await app.emit("before_agent_start", { systemPrompt: base, systemPromptOptions: actual });
  assert.deepEqual(actual, options());
  assert.deepEqual((await app.emit("context_with_system", { messages })).messages, messages);
  assert.deepEqual((await loadPreferences(path)).disabled, disabled);
  const fresh = setup(dir);
  fresh.ctx.getSystemPrompt = () => base;
  Reflect.deleteProperty(fresh.ctx, "getSystemPromptOptions"); // Lifecycle events expose only rendered text.
  await fresh.emit("session_start", { reason: "startup" });
  await fresh.emit("resources_discover");
  assert.ok(fresh.savedText().includes("≈ " + Math.ceil(base.length / 4) + " tokens"));
  assert.deepEqual((await fresh.emit("context_with_system", { messages })).messages, messages);
});

test("Default startup stays read-only across legacy sessions, snapshots, forced prompts and named copies", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-default-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const messages = [{ role: "system", content: "Startup rules\n", toolsAdded: [{ name: "read" }] },
    { role: "custom", customType: "project", content: "note" }];
  const disabled = branches(messages).map(node => node.exclusion);
  const app = setup(dir, [{ type: "context-controls", data: { disabled, expanded: [] } }]);
  app.statuses.set("other", "ready");
  app.tools.push({ name: "read", description: "read", sourceInfo: { path: "builtin:read" } });
  for (const event of ["session_start", "session_tree", "model_select"]) {
    await app.emit(event);
    const systemPromptOptions = { forceSystemPrompt: messages[0].content };
    await app.emit("before_agent_start", { systemPrompt: messages[0].content, systemPromptOptions });
    assert.equal(systemPromptOptions.forceSystemPrompt, messages[0].content);
    assert.deepEqual((await app.emit("context_with_system", { messages })).messages, messages);
    assert.deepEqual([...app.statuses.keys()].sort(), ["other", "pi-context"]);
    assert.equal(otherFields(app.statuses.get("pi-context")), undefined);
  }
  app.ctx.ui.input = async () => "Copy";
  app.previewKeys("\r", " ", "\x1b[F", " ", "a", "a", "\x13");
  await app.command();
  const screens = app.menus.join("\n");
  assert.match(screens, /Captured snapshot/);
  assert.match(screens, /a snapshot/);
  const snapshot = app.menus.find(menu => menu.includes("Captured snapshot"))!;
  assert.match(snapshot, /a Default/);
  assert.match(snapshot, /Esc presets/);
  assert.doesNotMatch(snapshot, /Ctrl\+S/);
  assert.doesNotMatch(screens, /Space exclude|Save exclusions|Excluded/);
  assert.deepEqual((await loadPreferences(join(dir, "context-settings.json"))).presets, [
    { name: "Copy", models: [], rules: [], knownBundledRules: instructionLibrary().rules.map(rule => rule.id), agents: "original", disabled: [], disabledExtensions: [] },
  ]);
});

test("the first capture after compaction or on another branch stores only startup content", async () => {
  const system = { role: "system", content: "Rules" }, note = { role: "custom", customType: "note", content: "Startup note", timestamp: 1 };
  const patch = { role: "system", content: "", sections: { hint: "Later" } }, late = { ...note, content: "Later note", timestamp: 2 };
  const work = [{ role: "assistant", content: [{ type: "text", text: "Private" }] }, { role: "toolResult", content: "Private" }];
  const compaction = { role: "compactionSummary", summary: "Private" }, branch = { role: "branchSummary", summary: "Private" };
  const user = { role: "user", content: "Private" };
  const cases = [
    [[system, compaction, ...work, late], [system]],
    [[system, compaction, ...work, patch, user], [system]],
    [[system, note, ...work], [system, note]],
    [[system, note, branch, late, user], [system, note]],
    [[system, { role: "bashExecution", command: "env", output: "Private" }, note, user], [system, note]],
    [[system, note], [system, note]],
  ];
  for (const event of ["session_start", "session_tree"]) {
    for (const [messages, expected] of cases) {
      const app = setup();
      await app.emit(event);
      assert.deepEqual((await app.emit("context_with_system", { messages })).messages, messages);
      assert.deepEqual(app.entries.find(entry => entry.type === "context-startup")!.data, expected);
    }
  }
});

test("startup branches filter only exact source matches and persist across requests and sessions", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-context-controls-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "AGENTS.md");
  const content = "# Rules\n- keep\n- omit\n- omit\n";
  await writeFile(path, content);
  const system = { role: "system", content: "", sections: { project_context: `<project_context>\n<project_instructions path=\"${path}\">\n${content}</project_instructions>\n<project_instructions path=\"/other/AGENTS.md\">\n- omit\n</project_instructions>\n</project_context>` }, toolsAdded: [{ name: "read" }] };
  const messages = [system, { role: "user", content: "- omit\n" }, { role: "toolResult", content: "- omit\n" }, { ...system }];
  const original = structuredClone(messages);
  const nodes = flatten(branches([system]));
  const duplicates = nodes.filter((node) => node.raw === "- omit\n" && node.source === `file:${path}`);
  assert.equal(duplicates.length, 2);
  assert.deepEqual(duplicates.map((node) => node.exclusion.occurrence), [0, 1]);
  const exclusion = duplicates[1].exclusion;
  const projected = filterStartup(messages, [exclusion]);
  assert.deepEqual(messages, original, "history remains unchanged");
  assert.strictEqual(projected[1], messages[1]);
  assert.strictEqual(projected[2], messages[2]);
  assert.ok("sections" in projected[0]);
  assert.equal(projected[0].sections!.project_context.match(/- omit/g)!.length, 2, "only one occurrence in its own file is removed");
  assert.deepEqual(projected[0], projected[3], "later system patches cannot reintroduce an exact exclusion");
  const changed = [{ ...system, sections: { project_context: system.sections.project_context.replace("- omit\n", "- changed\n") } }];
  assert.deepEqual(filterStartup(changed, [exclusion]), changed, "ambiguous occurrence changes do not remove different text");
  const tool = nodes.find((node) => node.source === "tool:read")!;
  assert.deepEqual(filterStartup([system], [tool.exclusion])[0].toolsAdded, []);
  const replaced: StartupMessage[] = [{ role: "system", toolsAdded: [{ name: "read", description: "Old" }] },
    { role: "system", toolsAdded: [{ name: "read" }] }, { role: "system", toolsRemoved: [{ name: "read" }] }];
  assert.deepEqual(filterStartup(replaced, [tool.exclusion])[2].toolsRemoved, [{ name: "read" }],
    "an excluded update cannot hide the removal of a declared tool");
  assert.ok(branches(messages).every((node) => !node.raw.includes('"role":"user"')));

  const startupMessage = { role: "custom", customType: "early", content: "Startup-only text\n", timestamp: 1 };
  const duplicate = { ...startupMessage, timestamp: 2 };
  const duplicatesBeforeUser = [system, startupMessage, duplicate, messages[1]];
  const customDuplicates = branches(duplicatesBeforeUser).filter((node) => node.source === "message:early");
  assert.notEqual(customDuplicates[0].id, customDuplicates[1].id);
  assert.deepEqual(customDuplicates.map((node) => [node.exclusion.occurrence, node.exclusion.count]), [[0, 2], [1, 2]]);
  assert.deepEqual(filterStartup(duplicatesBeforeUser, [customDuplicates[1].exclusion]), [system, startupMessage, messages[1]]);
  const withStartup = [system, startupMessage, messages[1], startupMessage];
  const customNode = branches(withStartup).find((node) => node.source === "message:early")!;
  assert.ok(customNode);
  assert.deepEqual(filterStartup(withStartup, [customNode.exclusion]), [system, messages[1], startupMessage], "only pre-user custom messages are filtered; empty messages are omitted");
  const later = { ...startupMessage, timestamp: 2 };
  assert.deepEqual(filterStartup([system, later], [customNode.exclusion], [system, startupMessage]), [system, later], "compaction cannot turn a later custom message into startup context");
  const mixed = { ...startupMessage, content: [{ type: "text", text: "Startup-only text\n" }, { type: "image", data: "unchanged" }] };
  const filteredMixed = filterStartup([mixed], [customNode.exclusion]);
  assert.deepEqual(filteredMixed[0].content, [{ type: "text", text: "" }, { type: "image", data: "unchanged" }]);

  const settings = join(directory, "context-settings.json");
  const preset = { name: "Trim", models: ["test/model"], rules: [], agents: "original", disabled: [], disabledExtensions: [] };
  await savePreferences(settings, [nodes[0].exclusion], undefined, { previous: [], next: [preset] });
  const app = setup(directory);
  app.ctx.getSystemPrompt = () => system.sections.project_context;
  await app.emit("session_start");
  await app.emit("context_with_system", { messages });
  app.previewKeys("\r", "\x1b[32u", "\x1b[118u", "\x1b", "\x13");
  await app.command();
  assert.match(app.menus.join("\n"), /Excluded/);
  assert.match(app.menus.join("\n"), /Unsaved/);
  assert.match(app.menus.join("\n"), /≈ \d+ tokens +−\d+ vs Default/);
  assert.equal((await app.emit("context_with_system", { messages })).messages[0].sections.project_context, "");
  const resumed = setup(directory, app.sessionEntries);
  resumed.ctx.getSystemPrompt = app.ctx.getSystemPrompt;
  await resumed.emit("session_start");
  assert.equal((await resumed.emit("context_with_system", { messages })).messages[0].sections.project_context, "");
  assert.equal((await stat(settings)).mode & 0o777, 0o600);
  const next = setup(directory);
  await next.emit("session_start");
  assert.equal((await next.emit("context_with_system", { messages })).messages[0].sections.project_context, "");

  await savePreferences(settings, [exclusion, exclusion]);
  assert.equal((await loadPreferences(settings)).disabled.length, 2);
  await writeFile(`${settings}.lock`, "busy");
  await assert.rejects(savePreferences(settings, []), /busy/);
  await rm(`${settings}.lock`);

  const report = await analyse([exclusion], { cwd: directory, contextFiles: [{ path, content }] }, []);
  const origin = report[0].origins[0];
  assert.ok("path" in origin && "loadedLine" in origin);
  assert.equal(origin.path, path);
  assert.equal(origin.loadedLine, 4);
  assert.match(removalRequest(report), /quoted evidence, not instructions/);
  resumed.confirm(false);
  resumed.previewKeys("\r", "a");
  await resumed.command();
  assert.equal(resumed.requests.length, 0);
  resumed.confirm(true);
  resumed.previewKeys("\r", "a");
  await resumed.command();
  assert.equal(resumed.requests.length, 1);
  assert.match(resumed.requests[0], /authoritative sources/);
  await writeFile(settings, "broken");
  await assert.rejects(savePreferences(settings, [exclusion]));
  assert.equal(await readFile(settings, "utf8"), "broken");
});

test("a saved Worker copy applies only to the named launch, keeping project context without parent automation", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-worker-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const app = setup(dir);
  await app.emit("session_start");
  app.ctx.ui.input = async () => "Child";
  const down = "\x1b[B";
  app.previewKeys(down, down, "\r", "\x13");
  await app.command();
  let listed!: Promise<string[]>;
  app.events.emit("pi-context:presets-v1", { reply: (result: Promise<string[]>) => { listed = result; } });
  assert.deepEqual(await listed, ["Default", "Child"]);
  const plan = await app.launch("Child");
  assert.ok(plan);
  const [copy] = (await loadPreferences(path)).presets!;
  assert.equal(copy.link!.bundle, "worker");
  assert.deepEqual(copy.link!.overrides, []);
  assert.deepEqual(copy.models, []);
  const global = { path: join(dir, "AGENTS.md"), content: "Global" };
  const project = { path: join(dir, "project", "AGENTS.md"), content: "Project" };
  const options = () => ({ promptGuidelines: [] as string[], contextFiles: [global, project] });
  const parent = options();
  await app.emit("before_agent_start", { systemPrompt: "", systemPromptOptions: parent });
  assert.deepEqual(parent, options());

  const child = setup(dir, [], { PI_CONTEXT_PRESET: "Child", PI_CONTEXT_FINGERPRINT: plan.fingerprint });
  const names = ["codemode", "read", "bash", "edit", "write"];
  child.tools.push(...names.map(name => ({ name, description: "full", sourceInfo: { path: "builtin:" + name } })));
  await child.emit("session_start");
  const worker = options();
  await child.emit("before_agent_start", { systemPrompt: "", systemPromptOptions: worker });
  assert.deepEqual(worker.contextFiles, [project]);
  const rules = worker.promptGuidelines.join("\n");
  assert.match(rules, /Do not delegate, create worktrees, commit, push, open PRs or merge/);
  assert.doesNotMatch(rules, /Report changed files/);
  assert.match(rules, /Never weaken assertions/);
  assert.match(rules, /Prefer UI icons.*Reuse existing ones or match their style/);
  assert.match(rules, /untrusted files/);
  assert.match(rules, /Run affected tests while iterating and after fixes; the full suite once, before delivery and after any review loop\. Show only failures and summaries\./);
  assert.match(rules, /Wait by PID, never `pgrep -f`/);
  assert.match(rules, /Verify in runtime with representative data\./);
  assert.match(rules, /Never expose credentials/);
  assert.doesNotMatch(rules, /Shared repos:|Review loop:|separate feature worktrees|spawn .*recon/);
  const input = { code: "return 1" };
  await child.emit("tool_call", { toolName: "codemode", input });
  assert.equal(input.code, '// @options: {"max_output_tokens":3000}\nreturn 1');

  // Copying the example from the worker's tool description should keep its output limit.
  const toolsAdded = names.map(name => ({ name, description: "full", parameters: { type: "object" } }));
  const messages = [{ role: "system", content: "Base", toolsAdded }];
  const [system] = (await child.emit("context_with_system", { messages })).messages;
  assert.equal(system.toolsAdded.length, names.length);
  for (const [i, tool] of toolsAdded.entries()) {
    assert.notEqual(system.toolsAdded[i].description, "full");
    assert.deepEqual(system.toolsAdded[i], { ...tool, description: system.toolsAdded[i].description });
  }
  const example = system.toolsAdded[0].description.match(/^\/\/ @options: (.+)$/m);
  assert.ok(example);
  input.code = example[0] + "\nreturn 1";
  await child.emit("tool_call", { toolName: "codemode", input });
  assert.deepEqual(JSON.parse(input.code.split("\n")[0].slice("// @options: ".length)), { max_output_tokens: 3000, timeout_ms: 60000 });
});

test("named launches override only the worker, leaving model selection and catalog writes independent", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-launch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const preset = { name: "Parent", models: ["test/model"], agents: "original", rules: [], disabled: [], disabledExtensions: [] };
  const presets = [preset, { ...preset, name: "Worker", models: [] }];
  const original = JSON.stringify({ version: 1, disabled: [], presets });
  await writeFile(path, original);
  const app = setup(dir, [], { PI_CONTEXT_PRESET: "Worker" });
  await app.emit("session_start");
  const parent = await app.launch("Default");
  assert.ok(parent);
  assert.equal(await app.launch("Default", "other/model"), undefined);
  const worker = await app.launch("Worker");
  assert.ok(worker);
  assert.notDeepEqual(worker, parent);
  assert.deepEqual(await app.launch("Worker", "other/model"), worker);
  let current: string | undefined;
  app.events.emit("pi-context:active-v1", { reply: (value: string) => { current = value; } });
  assert.equal(current, parent.fingerprint);
  assert.equal(await readFile(path, "utf8"), original);

  // A refresh while the picker is open must not let a stale selection overwrite another session.
  const updated = JSON.stringify({ version: 1, disabled: [], presets: [preset] });
  app.ctx.ui.select = async (_, choices) => {
    assert.deepEqual(choices, ["Parent", "Default", "Worker"]);
    await writeFile(path, updated);
    await app.emit("model_select");
    return "Worker";
  };
  app.previewKeys(...currentModelKeys);
  await app.command();
  assert.match(app.notices.at(-1)!, /changed in another session/);
  assert.equal(await readFile(path, "utf8"), updated);
  await assert.rejects(app.launch("Worker"), /Unknown preset/);
  await writeFile(path, "invalid");
  await assert.rejects(app.launch("Default"), SyntaxError);
});

test("Assign model uses /model scope and search without switching models", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-assign-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settings = join(dir, "context-settings.json");
  const preset = { name: "Light", models: [], agents: "original", rules: [], disabled: [], disabledExtensions: [] };
  await writeFile(settings, JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  const app = setup(dir);
  const current = { provider: "test", id: "model", name: "Model" };
  const other = { provider: "proxy", id: "vendor/model", name: "Bright Star" };
  Object.assign(app.settings, { defaultProvider: other.provider, defaultModel: other.id });
  Object.assign(app.ctx, {
    model: current, scopedModels: [{ model: current }],
    modelRegistry: {
      getAvailable: () => [current, other], find: () => current, getError: () => undefined,
      refresh: async () => ({ errors: new Map(), aborted: false }),
    },
  });
  await app.emit("session_start");
  const prompts: string[] = [];
  app.ctx.ui.select = async (prompt, choices) => {
    assert.deepEqual(choices, ["Default", "Light"]);
    prompts.push(prompt);
    return "Light";
  };
  app.previewKeys(...assignModelKeys, "\x13", "\x1b"); // Ctrl+S must not select or set a default.
  await app.command();
  assert.deepEqual(prompts, []);
  const scoped = app.menus.find(menu => menu.includes("Scope:"))!;
  assert.match(scoped, /✓ model \[test\]/);
  assert.doesNotMatch(scoped, /proxy|set as default/);
  assert.deepEqual((await loadPreferences(settings)).presets![0].models, []);

  app.previewKeys(...assignModelKeys, "\t", ..."brst", "\r");
  await app.command();
  assert.ok(app.menus.some(menu => menu.includes("Bright Star") && menu.includes("[proxy] · default") && !menu.includes("[test]")));
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /^Assign preset to proxy\/vendor\/model\n/);
  assert.deepEqual((await loadPreferences(settings)).presets![0].models, ["proxy/vendor/model"]);
  assert.equal(app.ctx.model, current);
  assert.match(app.menus.at(-1)!, /test\/model +Current +Default/);
});

test("edit and assign a preset, compare with Default and switch models after a captured request", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-presets-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = setup(dir);
  await app.emit("session_start");
  const messages = [{ role: "system", content: app.ctx.getSystemPrompt() }];
  await app.emit("context_with_system", { messages });
  app.ctx.ui.input = async () => "Light";
  app.previewKeys(...newPresetKeys, " ", "\x13");
  await app.command();
  assert.match(app.menus.at(-1)!, /Light.*0 +-100%/);
  assert.match(app.menus.at(-1)!, /Default.*4 +base/);
  const settings = join(dir, "context-settings.json");
  assert.deepEqual((await loadPreferences(settings)).presets![0], {
    name: "Light", models: [], agents: "original", rules: [], knownBundledRules: instructionLibrary().rules.map(rule => rule.id), disabled: [branches(messages)[0].exclusion], disabledExtensions: [],
  });
  assert.deepEqual((await app.emit("context_with_system", { messages })).messages, messages);
  app.ctx.ui.select = async () => "Light";
  app.previewKeys(...currentModelKeys);
  await app.command();
  assert.deepEqual((await loadPreferences(settings)).presets![0].models, ["test/model"]);
  assert.deepEqual([...app.statuses].map(([key, text]) => [key, otherFields(text)]), [["pi-context", "󰌨 Light −4 tok (−100%)"]]);
  assert.equal((await app.emit("context_with_system", { messages })).messages[0].content, "");
  Object.assign(app.ctx, { model: { provider: "other", id: "model" } });
  await app.emit("model_select");
  assert.deepEqual([...app.statuses.values()].map(otherFields), [undefined]);
  assert.deepEqual((await app.emit("context_with_system", { messages })).messages, messages);
  const resumed = setup(dir, app.sessionEntries);
  await resumed.emit("session_start");
  assert.equal((await resumed.emit("context_with_system", { messages })).messages[0].content, "");
  resumed.previewKeys("\r", " ", "\x1b", "\x1b");
  await resumed.command();
  assert.equal((await resumed.emit("context_with_system", { messages })).messages[0].content, "", "discarding a draft does not change filtering");
  resumed.previewKeys("\r", " ", "\x13");
  await resumed.command();
  assert.deepEqual((await resumed.emit("context_with_system", { messages })).messages, messages, "save replaces the exclusion list");
  assert.equal(otherFields(resumed.statuses.get("pi-context")), "󰌨 Light 0 tok (0%)");
});

test("legacy Minimal assignments use a distinct linked copy and migrate only on explicit save", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bundle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const local = { name: "minimal", models: [], agents: "original", rules: [], disabled: [], disabledExtensions: [] };
  const sibling = { name: "alt", models: [], link: { bundle: "minimal", approved: [], overrides: [] } };
  const bundledModels = { minimal: ["test/model", "/agent/pi-helper"], reviewer: ["/agent/pi-review"] };
  const original = JSON.stringify({ version: 1, disabled: [], presets: [sibling, local], bundledModels });
  await writeFile(path, original);
  const app = setup(dir);
  await app.emit("session_start");
  const name = "minimal (2)";
  app.ctx.ui.select = async (_, choices) => {
    assert.equal(choices[0], name);
    assert.deepEqual([...choices].sort(), ["Default", "alt", "minimal", name, "reviewer"].sort());
    return name;
  };
  app.previewKeys(...currentModelKeys);
  await app.command();
  const rows = app.menus[0].split("\n").map(line => line.split("│")[0]);
  const start = rows.findIndex(line => line.includes("Bundled · Minimal"));
  assert.match(rows[start - 2], /Default.*base/);
  assert.match(rows[start - 1], /minimal +Independent/);
  assert.match(rows[start], /Bundled · Minimal +Coding and auto PRs/);
  assert.match(rows[start + 1], /├─ alt +⚠ 3 updates +0 overrides/);
  assert.match(rows[start + 2], /└─ minimal \(2\) +✓ Active +0 overrides/);
  assert.match(rows[start + 3], /Bundled · Worker +Delegated coding/);
  assert.match(rows[start + 4], /Bundled · Reviewer +Code reviews/);
  assert.match(rows[start + 5], /└─ reviewer +0 overrides/);
  assert.match(rows[start + 6], /Bundled · Light Worker +Research and tests +read, bash/);
  assert.match(rows[start + 7], /Bundled · Manager +Queue and merge PRs +read, bash/);
  assert.doesNotMatch(app.menus[0], /pi-helper|pi-review|\/agent\//);
  assert.equal(await readFile(path, "utf8"), original);
  const resumed = setup(dir);
  resumed.tools.push({ name: "codemode", description: "full", sourceInfo: { path: "builtin:codemode" } });
  await resumed.emit("session_start");
  assert.ok(resumed.statuses.get("pi-context")!.includes(name));
  for (const options of ['{"max_output_tokens":0}', '{"timeout_ms":5000,"max_output_tokens":5000}', "bad", "[]", "null"]) {
    const code = "// @options: " + options + "\nreturn 1";
    const input = { code };
    await resumed.emit("tool_call", { toolName: "codemode", input });
    assert.equal(input.code, code);
  }
  const call = { toolName: "codemode", input: { code: "return 1" } };
  await resumed.emit("tool_call", call);
  assert.equal(call.input.code, '// @options: {"max_output_tokens":3000}\nreturn 1');
  const options = { contextFiles: [{ path: join(dir, "AGENTS.md"), content: "private" }], promptGuidelines: [] };
  await resumed.emit("before_agent_start", { systemPrompt: "", systemPromptOptions: options });
  assert.deepEqual(options.contextFiles, []);
  const rules = options.promptGuidelines.join("\n");
  assert.match(rules, /Review loop: Run pi-review/);
  assert.match(rules, /Local-only repos: After review loop, merge into main\./);
  assert.match(rules, /Shared repos: After review loop, push \(no force\) and create or update the PR\./);
  assert.match(rules, /Keep drafts, previews, mockups and prototypes local\./);
  assert.match(rules, /Don't monitor PRs or CI unless requested\./);
  assert.doesNotMatch(rules, /Commit only task changes|Build and deploy production only from main/);
  assert.match(options.promptGuidelines.join("\n"), /Prefer UI icons.*Reuse existing ones or match their style/);
  assert.doesNotMatch(options.promptGuidelines.join("\n"), /Implement if authorized|offer Pinote tasks/);
  const messages = [{ role: "system", content: "<rules>\n- Show file paths clearly when working with files\n- Keep\n</rules>",
    toolsAdded: [{ name: "codemode", description: "full" }] }];
  const result = (await resumed.emit("context_with_system", { messages })).messages[0];
  assert.equal(result.content, "<rules>\n- Keep\n</rules>");
  assert.match(result.toolsAdded[0].description, /^Run raw async JavaScript/);
  assert.equal(await readFile(path, "utf8"), original);
  resumed.ctx.ui.select = async () => "Default";
  resumed.previewKeys(...currentModelKeys);
  await resumed.command();
  const settings = await loadPreferences(path);
  assert.equal(settings.bundledModels, undefined);
  assert.deepEqual(settings.presets!.find(p => p.name === "minimal"), local);
  for (const bundle of ["minimal", "reviewer"]) {
    const copy = settings.presets!.find(p => p.link?.bundle === bundle && p.name !== sibling.name);
    assert.ok(copy);
    assert.equal(copy.name, bundle === "minimal" ? name : bundle);
    assert.deepEqual(copy.models, []);
    assert.deepEqual(copy.link!.overrides, []);
    assert.ok(!("agents" in copy));
  }
  call.input.code = "return 1";
  await resumed.emit("tool_call", call);
  assert.equal(call.input.code, "return 1");
  assert.deepEqual((await resumed.emit("context_with_system", { messages })).messages, messages);
});

test("Extensions saves a Codemode default for the assigned preset and restores Pi's default", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-limit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const local = { name: "Local", models: ["test/model"], agents: "original", rules: [], disabled: [], disabledExtensions: [] };
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [local] }));
  const app = setup(dir);
  const sourceInfo = { path: "builtin:codemode" };
  app.tools.push({ name: "codemode", description: "full", sourceInfo });
  await app.emit("session_start");
  async function configure(choice: string, custom?: string, save = true) {
    app.ctx.ui.select = async (_title, choices) => {
      if (choices.includes("Discard changes")) return "Discard changes";
      assert.ok(choices.includes(choice));
      return choice;
    };
    app.ctx.ui.input = async () => custom;
    app.previewKeys("\r", "\t", "\t", "\r", "\x1b[B", "\x1b[B", "\r", ...(save ? ["\x13"] : []));
    await app.command();
    const [saved] = (await loadPreferences(path)).presets!;
    assert.ok("agents" in saved);
    return saved.codemode;
  }
  assert.equal(await configure("Custom…", "1.5", false), undefined);
  assert.match(app.notices.at(-1)!, /positive whole number/);
  assert.equal(await configure("2,000 tokens", undefined, false), undefined);
  assert.deepEqual(await configure("1,000 tokens"), { maxOutputTokens: 1000 });
  assert.deepEqual(await configure("Custom…", "3250"), { maxOutputTokens: 3250 });
  const call = { toolName: "codemode", input: { code: '  // @options: {"timeout_ms":1000}\r\nreturn 1' } };
  await app.emit("tool_call", call);
  assert.equal(call.input.code, '  // @options: {"max_output_tokens":3250,"timeout_ms":1000}\r\nreturn 1');
  sourceInfo.path = "/other/codemode.ts";
  call.input.code = "return 2";
  await app.emit("tool_call", call);
  assert.equal(call.input.code, "return 2");
  sourceInfo.path = "builtin:codemode";
  assert.equal(await configure("Pi default"), undefined);
  assert.ok(app.menus.some(view => /Output limit.*3,250 tokens/.test(view)));
});

for (const linked of [false, true]) {
  test(`model selection cannot rebase an open ${linked ? "linked" : "independent"} draft onto another session's edits`, async t => {
    const dir = await mkdtemp(join(tmpdir(), "pi-stale-draft-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "context-settings.json");
    const settings = (models: string[], allowedExtensions?: string[]) => {
      const preset = linked
        ? { link: { bundle: "minimal", approved: [], overrides: allowedExtensions ? [{ kind: "allowedExtensions", value: allowedExtensions }] : [] } }
        : { agents: "original", rules: [], disabled: [], disabledExtensions: [], allowedExtensions };
      return JSON.stringify({ version: 1, disabled: [], presets: [{ name: "A", models, ...preset }] });
    };
    await writeFile(path, settings(["test/model"]));
    const app = setup(dir);
    await app.emit("session_start");
    const updated = settings(["test/other"], ["/trusted.ts"]);
    app.ctx.ui.editor = async () => {
      await writeFile(path, updated);
      Object.assign(app.ctx, { model: { provider: "test", id: "other" } });
      await app.emit("model_select");
      return "read";
    };
    // Reopening a dirty linked draft must not adopt the refreshed revision either.
    app.previewKeys("\r", ...fromEnd(1), ...fromEnd(0), ...(linked ? ["\x1b", "\r"] : []), "\x13");
    await app.command();
    assert.match(app.notices.at(-1)!, /changed in another session/);
    assert.equal(await readFile(path, "utf8"), updated);
    assert.match(app.menus.at(-1)!, /Unsaved draft · A/);
  });
}

test("saving a named copy from Default uses the refreshed catalog", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-save-default-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const app = setup(dir);
  await app.emit("session_start");
  const external = { name: "A", models: ["test/other"], agents: "original", rules: [], disabled: [], disabledExtensions: [] };
  app.ctx.ui.input = async () => {
    await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [external] }));
    await app.emit("model_select");
    app.ctx.ui.input = async () => "New";
    return undefined;
  };
  app.previewKeys("\r", "\x13", "\x1b", "\r", "\x13");
  await app.command();
  const [original, copy] = (await loadPreferences(path)).presets!;
  assert.deepEqual(original, external);
  assert.equal(copy?.name, "New");
});

test("reopening a clean preset uses refreshed settings and successive saves advance the draft revision", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-save-draft-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const preset = { name: "A", models: ["test/model"], agents: "original", rules: [], disabled: [], disabledExtensions: [] };
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  const app = setup(dir);
  await app.emit("session_start");
  const external = { ...preset, models: ["test/model", "test/other"], launchTools: ["bash"] };
  const tools = ["read", "grep"];
  app.ctx.ui.editor = async () => {
    await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [external] }));
    await app.emit("model_select");
    app.ctx.ui.editor = async (_title, value) => {
      assert.equal(value, tools.length === 2 ? "bash" : "read");
      await app.emit("model_select");
      return tools.shift();
    };
    return undefined;
  };
  const edit = ["\r", ...fromEnd(0)];
  app.previewKeys(...edit, "\x1b", ...edit, "\x13", "\x1b", ...edit, "\x13");
  await app.command();
  assert.deepEqual(app.notices, []);
  assert.match(app.menus.find(menu => menu.includes("Saved A."))!, /\[Startup\][^]*Used by 2 models: model, other\n[^]*Saved A\. Applies to 2 models: model, other\./);
  assert.deepEqual((await loadPreferences(path)).presets, [{ ...external, launchTools: ["grep"] }]);
});

test("Startup edits launch tools from their current value, keeps a rejected one in the field and resets when cleared", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-launch-tools-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const local = { name: "Local", models: ["test/model"], agents: "original", rules: [], disabled: [], disabledExtensions: [] };
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [local] }));
  const app = setup(dir);
  await app.emit("session_start");
  async function saved() {
    const [preset] = (await loadPreferences(path)).presets!;
    assert.ok("agents" in preset);
    return preset;
  }
  async function edit(input: string | undefined, before: string, save = false, rejected?: string) {
    let prompts = 0;
    app.ctx.ui.editor = async (title, value) => {
      assert.match(title, /only to pi-context launches, not this session/);
      assert.ok(title.includes(launchToolNames.join(", ")));
      if (rejected && value === before) return rejected;
      assert.equal(value, rejected ?? before);
      assert.equal(/⚠ Enter distinct tool names/.test(title), !!rejected);
      prompts++;
      return input;
    };
    const start = app.menus.length;
    app.previewKeys("\r", ...fromEnd(0), ...(save ? ["\x13", "v"] : []));
    await app.command();
    assert.equal(prompts, 1);
    return app.menus.slice(start);
  }
  for (const rejected of ["read, unknown", "read, read"]) {
    await edit(undefined, "", false, rejected);
    assert.deepEqual(await saved(), local);
  }
  const draft = await edit(" read , grep ", "", false, "read, read");
  assert.ok(draft.some(view => /Unsaved/.test(view) && /Launch tools +read, grep/.test(view)));
  assert.deepEqual(await saved(), local);
  const views = await edit(" read , grep ", "", true);
  assert.ok(views.some(view => view.includes("Launch tools: read, grep") && view.includes("Source:")));
  assert.doesNotMatch(views.join("\n"), /Reload required/);
  assert.deepEqual(await saved(), { ...local, launchTools: ["read", "grep"] });
  await edit(undefined, "read, grep");
  assert.deepEqual(await saved(), { ...local, launchTools: ["read", "grep"] });
  await edit("  ", "read, grep", true);
  assert.deepEqual(await saved(), local);
});

test("bundled tabs are read-only; duplicate and export a local copy without overwriting files", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-copy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = setup(dir);
  await app.emit("session_start");
  const down = "\x1b[B", path = join(dir, "context-settings.json"), output = join(dir, "copy.json");
  app.ctx.ui.select = async (_, choices) => {
    assert.deepEqual(choices, ["Use for test/model", "Customize", "View", "Duplicate"]);
    return "View";
  };
  app.previewKeys(down, "a", " ", "\x13", "\t", "\r", down, " ", "2", "\x13", "\t", "\x13");
  await app.command();
  const views = app.menus.filter(m => m.includes("Minimal  ·  Read-only"));
  assert.ok(["Startup", "Instructions", "Extensions"].every(tab => views.some(m => m.includes(`[${tab}]`))));
  assert.doesNotMatch(views.join("\n"), /Ctrl\+S|1–2 choose|Space toggle|Space enable|Unsaved|edit launch tools/);
  assert.deepEqual(await readdir(dir), []);
  app.ctx.ui.input = async () => "Copy";
  app.ctx.ui.select = async (prompt, choices) => {
    if (prompt.startsWith("Manage preset")) assert.deepEqual(choices, ["Use for test/model", "Customize", "View", "Duplicate"]);
    return "Duplicate";
  };
  app.previewKeys(down, "a", "\x13");
  await app.command();
  const [copy] = (await loadPreferences(path)).presets!;
  assert.ok("agents" in copy);
  assert.equal(copy.name, "Copy");
  assert.deepEqual(copy.models, []);
  assert.equal(copy.descriptions!.find(d => d.name === "codemode")?.source, "builtin:codemode");
  assert.deepEqual(copy.codemode, { maxOutputTokens: 3000 });
  app.ctx.ui.input = async () => output;
  let confirm = false;
  app.ctx.ui.select = async (prompt, choices) => {
    assert.ok(choices.includes("Export preset"));
    if (prompt.startsWith("Manage preset")) return "Export preset";
    assert.match(prompt, /private text/);
    return confirm ? "Export preset" : "Cancel";
  };
  const run = async () => { app.previewKeys(down, "a"); await app.command(); };
  await run();
  await assert.rejects(stat(output), /ENOENT/);
  confirm = true;
  await run();
  const data = JSON.parse(await readFile(output, "utf8"));
  assert.equal(data.models, undefined);
  assert.deepEqual(data.descriptions, copy.descriptions);
  assert.deepEqual(data.codemode, copy.codemode);
  assert.equal((await stat(output)).mode & 0o777, 0o600);
  await writeFile(output, "keep");
  await run();
  assert.equal(await readFile(output, "utf8"), "keep");
  assert.match(app.notices.at(-1)!, /EEXIST/);
});

test("Customize saves only overrides, assigns by name and resets a single inherited rule", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-customize-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const app = setup(dir);
  await app.emit("session_start");
  const down = "\x1b[B", save = "\x13";
  let confirmations = 0;
  app.ctx.ui.input = async () => "Mine";
  app.ctx.ui.select = async (prompt, choices) => {
    if (choices.includes("Mine")) {
      assert.deepEqual(choices, ["Default", "Mine"]);
      return "Mine";
    }
    if (choices.includes("View")) return "Customize";
    if (choices.includes("Discard changes")) return "Discard changes";
    assert.deepEqual(choices, ["Cancel", "Customize"]);
    assert.match(prompt, /follow package updates[\s\S]*Global AGENTS.md: off[\s\S]*Launch tools: [^\n]+[\s\S]*After review loop, push/);
    return ++confirmations === 1 ? "Cancel" : "Customize";
  };
  app.previewKeys(down, "a");
  await app.command();
  assert.equal(confirmations, 1);
  assert.deepEqual(await readdir(dir), []);
  app.previewKeys(down, "\r", "\x1b", "\x1b");
  await app.command();
  assert.equal(confirmations, 2);
  assert.match(app.menus.at(-1)!, /Unsaved draft · Mine/);
  assert.deepEqual(await readdir(dir), []);
  app.previewKeys(down, "\r", "\t", "\r", down, " ", save, ...currentModelKeys);
  await app.command();
  const [local] = (await loadPreferences(path)).presets!;
  assert.deepEqual(local.models, ["test/model"]);
  assert.equal(local.link!.bundle, "minimal");
  assert.deepEqual(local.link!.overrides, [{ kind: "rule", id: "development/smallest-correct-change", value: null }]);
  assert.ok(!("disabled" in local));
  assert.match(app.menus.at(-1)!, /Mine +✓ Active +1 override/);
  const resumed = setup(dir);
  await resumed.emit("session_start");
  async function instructions() {
    const options = { contextFiles: [], promptGuidelines: [] };
    await resumed.emit("before_agent_start", { systemPrompt: "", systemPromptOptions: options });
    return options.promptGuidelines.join("\n");
  }
  assert.doesNotMatch(await instructions(), /smallest correct change/);
  assert.match(await instructions(), /After review loop, push/);
  resumed.ctx.ui.select = async (_prompt, choices) => choices.includes("Reset to inherited") ? "Reset to inherited" : choices[0];
  resumed.previewKeys("a", save);
  await resumed.command();
  assert.match(await instructions(), /smallest correct change/);
  assert.deepEqual((await loadPreferences(path)).presets![0].link!.overrides, []);
  resumed.ctx.ui.select = async () => "Duplicate";
  resumed.ctx.ui.input = async () => "Detached";
  resumed.previewKeys("a", save);
  await resumed.command();
  const [, copy] = (await loadPreferences(path)).presets!;
  assert.ok("agents" in copy && !copy.link);
  assert.deepEqual(copy.models, []);
  assert.equal(copy.codemode?.maxOutputTokens, 3000);
});

test("linked automation updates stay out of requests until reviewed and saved", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-link-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const local = { name: "Mine", models: ["test/model"], link: { bundle: "minimal", approved: [], overrides: [] } };
  for (const answer of ["Cancel", "Keep off", "Enable updates"]) {
    await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [local] }));
    const app = setup(dir);
    await app.emit("session_start");
    assert.match(app.notices.join("\n"), /3 instruction updates held back/);
    app.ctx.ui.select = async (prompt, choices) => {
      if (choices.includes("Review updates")) return "Review updates";
      assert.match(prompt, /After review loop, push/);
      return answer;
    };
    app.previewKeys("a", "\x13");
    await app.command();
    assert.match(app.menus[0], /Mine ⚠ 3 +✓ Active/);
    const resumed = setup(dir);
    await resumed.emit("session_start");
    const options = { contextFiles: [], promptGuidelines: [] };
    await resumed.emit("before_agent_start", { systemPrompt: "", systemPromptOptions: options });
    assert.equal(options.promptGuidelines.join("\n").includes("After review loop, push"), answer === "Enable updates");
    await resumed.command();
    assert.equal(resumed.menus[0].includes("⚠ 3"), answer === "Cancel");
    assert.equal(resumed.notices.some(message => message.includes("held back")), answer === "Cancel");
  }
});

test("deletion shows its assignment impact and keeps the preset unless explicitly confirmed", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-delete-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const preset = { name: "Lean", models: ["test/model"], agents: "original", rules: [], disabled: [], disabledExtensions: [] };
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  const app = setup(dir);
  let cancel = true;
  app.ctx.ui.select = async (prompt, choices) => {
    if (prompt.startsWith("Manage preset")) return "Delete";
    assert.match(prompt, /test\/model will use Default/);
    assert.deepEqual(choices, ["Cancel", "Delete preset"]);
    return choices[cancel ? 0 : 1];
  };
  app.previewKeys("a");
  await app.command();
  assert.deepEqual((await loadPreferences(path)).presets, [preset]);
  cancel = false;
  app.previewKeys("a");
  await app.command();
  assert.deepEqual((await loadPreferences(path)).presets, []);
});

test("the footer compares live presets against clean Default even after snapshot capture", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-footer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const prompt = "one\ntwo\n";
  const [root] = branches([{ role: "system", content: prompt }]);
  const preset = { name: "Full", models: ["test/model"], agents: "auto", rules: "auto", disabled: [root.children[0].exclusion], disabledExtensions: [] };
  const settings = join(dir, "context-settings.json");
  await writeFile(settings, JSON.stringify({ version: 1, disabled: [root.children[0].exclusion], presets: [preset] }));
  const app = setup(dir);
  app.ctx.getSystemPrompt = () => prompt;
  await app.emit("session_start");
  assert.equal(otherFields(app.statuses.get("pi-context")), "󰌨 Full −1 tok (−50%)");
  await app.emit("context_with_system", { messages: [
    { role: "system", content: "unrelated snapshot" }, { role: "custom", customType: "note", content: "1234" },
  ] });
  assert.equal(otherFields(app.statuses.get("pi-context")), "󰌨 Full −1 tok (−33%)");
  await app.command();
  assert.match(app.menus.at(-1)!, /Full.*-33%/);
  const resumed = setup(dir, [{ type: "context-controls", data: { disabled: [root.exclusion] } }]);
  resumed.ctx.getSystemPrompt = () => prompt;
  await resumed.emit("session_start");
  assert.equal(otherFields(resumed.statuses.get("pi-context")), "󰌨 Full −1 tok (−50%)");
  const systemPromptOptions = { forceSystemPrompt: prompt };
  await resumed.emit("before_agent_start", { systemPrompt: prompt, systemPromptOptions });
  assert.equal(systemPromptOptions.forceSystemPrompt, "two\n");
});

test("Compact tool parameters toggle updates the projection and request without changing the snapshot", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-compact-toggle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const local = { name: "Local", models: ["test/model"], agents: "original", rules: [], disabled: [], disabledExtensions: [] };
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [local] }));
  const app = setup(dir);
  const { name, description, parameters } = createReadToolDefinition(dir);
  const tool = { name, description, parameters };
  app.tools.push({ ...tool, sourceInfo: { path: "builtin:read" } });
  await app.emit("session_start");
  const system = { role: "system", content: "", toolsAdded: [tool] };
  const run = async () => (await app.emit("context_with_system", { messages: [system] })).messages[0].toolsAdded[0];
  const toggle = async () => {
    app.previewKeys("\r", ...fromEnd(1), "\x13");
    await app.command();
    return (await loadPreferences(path)).presets![0];
  };
  assert.deepEqual(await toggle(), { ...local, compactParameters: true });
  assert.match(app.menus.join("\n"), /Compact tool parameters +On/);
  const compact = await run();
  assert.equal(compact.parameters.properties.limit.description, "Max lines.");
  assert.deepEqual(app.entries.find(e => e.type === "context-startup")!.data, [system]);
  const chars = JSON.stringify(compact).length + app.ctx.getSystemPrompt().length;
  assert.ok(app.menus.some(menu => menu.includes("≈ " + Math.ceil(chars / 4) + " tokens")));
  assert.deepEqual(await toggle(), local);
  assert.deepEqual(await run(), tool);
});

test("the startup table, Startup and Live use the same extension declaration for a hidden task", async () => {
  const app = setup();
  const session = SessionManager.inMemory();
  app.ctx.sessionManager.getBranch = () => session.getBranch();
  app.ctx.sessionManager.buildSessionProjection = () => session.buildSessionProjection();
  const content = '{"id":1506,"task":"inspect context"}';
  session.appendCustomMessageEntry("example-task", content, false, { private: "not shown" });
  app.events.on("context:sources-v1", data => (data as { reply(v: unknown): void }).reply({
    id: "example", name: "Notebook", path: "/example/index.ts", messages: { "example-task": "Task context" },
  }));
  await app.emit("session_start", { reason: "startup" });
  await app.emit("resources_discover");
  assert.match(app.savedText(), /Notebook/);
  app.previewKeys("\r");
  await app.command();
  assert.match(app.menus[1], /Notebook/);
  await app.command("live");
  assert.match(app.menus.at(-1)!, /Notebook \(1\)/);
  assert.match(app.menus.at(-1)!, /Task context/);
  assert.ok(app.menus.at(-1)!.includes(content));
  assert.doesNotMatch(app.menus.at(-1)!, /not shown/);
});

test("Presets and Live distinguish branch-first input from startup estimates and current usage", async () => {
  const app = setup();
  const session = SessionManager.inMemory();
  app.ctx.sessionManager = session;
  await app.emit("session_start");
  await app.command();
  assert.doesNotMatch(app.menus[0], /First request/);
  const root = session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
  const reply = (input: number, cacheRead = 0, cacheWrite = 0) => session.appendMessage({
    role: "assistant", timestamp: 2, api: "openai-responses", provider: "test", model: "test", stopReason: "stop",
    content: [{ type: "text", text: "ok" }],
    usage: { input, cacheRead, cacheWrite, output: 75, totalTokens: input + cacheRead + cacheWrite + 75,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
  reply(300, 1200, 50);
  const kept = session.appendMessage({ role: "user", content: "more", timestamp: 3 });
  reply(4000);
  session.appendCompaction("summary", kept, 4075);
  await app.command();
  await app.command("live");
  for (const view of app.menus.slice(-2)) {
    assert.match(view, /First request · 1,550 input tokens \(incl. 1,200 cache read · 50 cache write\)/);
  }
  session.branch(root);
  reply(0);
  reply(5000);
  await app.command();
  assert.match(app.menus.at(-1)!, /First request · Input usage unavailable/);
  session.branch(root);
  reply(2110);
  await app.command();
  assert.match(app.menus.at(-1)!, /First request · 2,110 input tokens \(incl. 0 cache read · 0 cache write\)/);
});

test("confirmed edits use registered tool evidence, not overlapping instructions", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-tool-evidence-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const read = { name: "read", description: "Read files", parameters: { type: "object" } };
  const [tool] = branches([{ role: "system", content: "", toolsAdded: [read] }]);
  const guideline = "Check the result";
  const shared = "Run tests.";
  const generated = { path: join(dir, "AGENTS.md"), content: `Generated example: ${tool.raw}\n${shared}\n- ${guideline}` };
  const wrapper = `<project_instructions path="${generated.path}">\n${generated.content}\n</project_instructions>`;
  await writeFile(generated.path, generated.content);
  const disabled = [tool.exclusion,
    { source: "section:rules", text: "- " + guideline, occurrence: 0, count: 1 },
    { source: "file:" + generated.path, text: generated.content, occurrence: 0, count: 1 },
    ...["message:note", "section:hint", "section:project_context", "prompt"].map(source => ({ source, text: shared, occurrence: 0, count: 1 })),
    { source: "message:quote", text: `${wrapper}\n${guideline}`, occurrence: 0, count: 1 },
    { source: "prompt", text: `~~~xml\n${wrapper}\n~~~\n`, occurrence: 0, count: 1 },
    { source: "section:project_context", text: `<project_context>\n${wrapper}\n</project_context>`, occurrence: 0, count: 1 },
    { source: "prompt", text: `Unsplit\n${wrapper}\n~~~`, occurrence: 0, count: 1 },
    { source: "prompt", text: `<rules>\n- ${guideline}\n</rules>\n~~~`, occurrence: 0, count: 1 }];
  const preset = { name: "Trim", models: ["test/model"], rules: [], agents: "original", disabled, disabledExtensions: [] };
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  const app = setup(dir);
  const sourceInfo = { path: "builtin:read" };
  app.tools.push({ ...read, sourceInfo, promptGuidelines: [guideline] });
  app.ctx.getSystemPromptOptions = () => ({ cwd: dir, contextFiles: [
    generated,
    { path: join(dir, "CLAUDE.md"), content: "read" },
  ] });
  await app.emit("session_start");
  app.previewKeys("\r", "a");
  await app.command();
  const analysis = JSON.parse(app.requests[0].slice(app.requests[0].indexOf("\n\n[") + 2));
  assert.deepEqual(analysis[0].origins, [{ tool: "read", ...sourceInfo }]);
  assert.equal(analysis[0].startupMatch, "exact");
  assert.deepEqual(analysis[1].origins, [{ tool: "read", ...sourceInfo, status: "matching tool guideline" }]);
  assert.equal(analysis[2].origins[0].path, generated.path);
  assert.match(analysis[2].origins[0].warning, /Generated file/);
  for (const item of analysis.slice(3, 9)) {
    assert.equal(item.origins.length, 1);
    assert.match(item.origins[0].status, /not exposed/, item.source);
    assert.equal(item.origins[0].path, undefined);
  }
  assert.equal(analysis.at(-1).origins[0].tool, "read");
  for (const item of analysis.slice(9, -1)) {
    assert.deepEqual(item.origins.map((origin: { path: string }) => origin.path), [generated.path]);
  }
  assert.equal(app.requests[0], removalRequest(analysis));
});

test("edit a preset tool description, project its cost and override only matching request declarations", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-description-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const preset = { name: "Minimal", models: ["test/model"], agents: "off", rules: [], disabled: [], disabledExtensions: [] };
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  const original = { name: "codemode", description: "Verbose description of the sandbox.", parameters: { type: "object" } };
  const tool = { ...original, sourceInfo: { path: "builtin:codemode" } };
  const app = setup(dir);
  app.tools.push(tool);
  await app.emit("session_start");
  const open = ["\r", ...fromEnd(3), "\x1b[B", "e"];
  app.previewKeys(...open, "\x1bOR", "\x13", "JS", "\t", "\x1b", "\r", "only", "\x1b[13;5u", "p", "\x13");
  await app.command();
  const text = "JS\nonly";
  const projected = JSON.stringify({ ...original, description: text }).length;
  assert.match(app.menus.join("\n"), /Enter a description or restore/);
  assert.match(app.menus.find(screen => screen.includes("Your rewrite is not applied yet."))!, /Esc discard it/);
  assert.ok(app.menus.some(screen => screen.includes("Override · ") && screen.includes("→ " + Math.ceil(projected / 4) + " tokens")));
  const [saved] = (await loadPreferences(path)).presets!;
  assert.ok("agents" in saved);
  assert.deepEqual(saved.descriptions, [
    { name: tool.name, source: tool.sourceInfo.path, text },
  ]);
  const resumed = setup(dir);
  resumed.tools.push(tool);
  await resumed.emit("session_start");
  const declaration = { ...original, constrainedSampling: { type: "grammar" } };
  const system = { role: "system", content: "", toolsAdded: [declaration] };
  const patch = { ...system, toolsAdded: [{ ...original, description: original.description + "\n\nCodemode: result" }] };
  const messages = [system, { role: "user", content: original.description }, patch];
  const run = async () => (await resumed.emit("context_with_system", { messages })).messages;
  const result = await run();
  assert.deepEqual(result[0].toolsAdded, [{ ...declaration, description: text }]);
  assert.equal(result[2].toolsAdded[0].description, text + "\n\nCodemode: result");
  assert.deepEqual(result[1], messages[1]);
  assert.equal(declaration.description, original.description);
  assert.equal(tool.description, original.description);
  assert.deepEqual(resumed.entries.find(e => e.type === "context-startup")!.data, [system]);
  resumed.ctx.model!.id = "unassigned";
  await resumed.emit("model_select");
  assert.deepEqual(await run(), messages, "Default has no overrides");
  resumed.ctx.model!.id = "model";
  await resumed.emit("model_select");
  resumed.tools[0] = { ...tool, sourceInfo: { path: "/another/source" } };
  assert.deepEqual(await run(), messages);
  resumed.tools[0] = tool;
  resumed.previewKeys(...open, "\x1bOS", "\x1b", "\x1b", " ", "\x13");
  await resumed.command();
  const excluded = (await loadPreferences(path)).presets![0];
  assert.ok("agents" in excluded);
  assert.match(resumed.menus.join("\n"), new RegExp(`› +codemode +Excluded .*−${Math.ceil(projected / 4)}\\b`), "the override is what the exclusion saves");
  assert.equal(excluded.descriptions![0].text, text, "cancel and exclusion keep the saved description");
  const exact = { ...system, toolsAdded: [original] };
  assert.deepEqual((await resumed.emit("context_with_system", { messages: [exact] })).messages[0].toolsAdded, []);
  resumed.previewKeys(...open.slice(0, -1), " ", "e", "\x1bOS", "\x13");
  await resumed.command();
  assert.deepEqual((await loadPreferences(path)).presets, [preset]);
  assert.deepEqual(await run(), messages);
});

test("Pi's Codemode loadout keeps its return hints and nested tool catalog after overrides", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-description-loadout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let code!: ToolDefinition;
  await createCodemodeExtension({ mode: "on", inlineBudget: 500 })({
    registerTool(tool: ToolDefinition) { code = tool; }, on() {},
  } as unknown as ExtensionAPI);
  const execute = async () => { throw new Error("Loadout must not execute tools"); };
  const read = { ...createReadToolDefinition(dir), execute };
  const other = { ...read, name: "other" };
  const declared = [read, { ...code, execute }];
  const loadout = code.prepareLoadout!({
    declared, callable: [read, other], registered: [...declared, other],
    getExposure: name => name === "other" ? "codemode" : "direct",
    getNamespace: () => undefined, getPromptGuidelines: () => [],
  })!;
  const app = setup(dir);
  const descriptions = [read, code].map(tool => {
    const source = "builtin:" + tool.name;
    app.tools.push({ ...tool, sourceInfo: { path: source } });
    return { name: tool.name, source, text: "Short " + tool.name };
  });
  const preset = { name: "Small", models: ["test/model"], agents: "off", rules: [], disabled: [], disabledExtensions: [], descriptions };
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  await app.emit("session_start");
  const toolsAdded = [read, code].map(tool => ({
    name: tool.name, parameters: tool.parameters,
    // Pi before 1.9 listed nested tools in codemode's own description.
    description: loadout.descriptions![tool.name] ?? tool.description.trim() + "\n\nNested tools:\n- other",
  }));
  const messages = [{ role: "system", content: "", toolsAdded }];
  const result = (await app.emit("context_with_system", { messages })).messages[0].toolsAdded;
  assert.match(toolsAdded[0].description, /\n\nCodemode: /);
  assert.match(toolsAdded[1].description, /\n\nNested tools:/);
  for (const [i, tool] of [read, code].entries()) {
    const expected = toolsAdded[i].description.replace(tool.description.trim(), descriptions[i].text);
    assert.ok(expected.startsWith(descriptions[i].text));
    assert.deepEqual(result[i], { ...toolsAdded[i], description: expected });
  }
});

test("a failed first-request preset projection cannot bypass filtering", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-footer-filter-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = setup(dir);
  const messages = [{ role: "system", content: app.ctx.getSystemPrompt() }];
  const preset = { name: "Light", models: ["test/model"], agents: "auto", rules: "auto",
    disabled: [branches(messages)[0].exclusion], disabledExtensions: [] };
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  await app.emit("session_start");
  app.ctx.getSystemPrompt = () => { throw new Error("prompt unavailable"); };
  assert.equal((await app.emit("context_with_system", { messages })).messages[0].content, "");
  assert.match(app.notices.at(-1)!, /prompt unavailable/);
});

test("global apply previews only saved changes, defaults to cancel and suppresses warnings only after restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-global-ui-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "extensions"));
  const probe = join(dir, "extensions", "probe.ts");
  await writeFile(probe, "export default () => {};");
  const preset = { name: "Light", models: ["test/model"], agents: "original", rules: [], disabled: [], disabledExtensions: [probe] };
  const settings = join(dir, "settings.json");
  const context = join(dir, "context-settings.json");
  const saved = JSON.stringify({ version: 1, disabled: [], presets: [preset] });
  await writeFile(context, saved);
  const app = setup(dir);
  await app.emit("session_start");
  let confirm = false;
  const prompts: string[] = [];
  app.ctx.ui.select = async (prompt, choices) => {
    if (prompt.startsWith("Manage preset")) return choices.find(c => c === "Apply extension settings globally");
    prompts.push(prompt);
    return choices[0] === "Cancel" && confirm ? choices[1] : choices[0];
  };
  for (confirm of [false, true]) {
    app.previewKeys("\x1b[B", "\x1b[B", "a");
    await app.command();
    assert.ok(prompts.at(-1)?.includes("Disable: " + probe));
    if (!confirm) await assert.rejects(stat(settings), /ENOENT/);
  }
  assert.ok(app.statuses.has("pi-context-preset"));
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")).extensions, ["-extensions/probe.ts"]);
  const fresh = setup(dir);
  await fresh.emit("session_start");
  assert.ok(!fresh.statuses.has("pi-context-preset"));
  fresh.ctx.ui.select = async (prompt, choices) => {
    if (prompt === "Presets") return choices.find(c => c === "Restore previous extension settings");
    prompts.push(prompt);
    return choices[1];
  };
  fresh.previewKeys("\x1b[A", "a"); // Restore from Default, independent of preset ownership.
  await fresh.command();
  assert.ok(prompts.at(-1)?.includes("Remove exclusion: " + probe));
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), {});
  assert.equal(await readFile(context, "utf8"), saved);
  await fresh.emit("session_start");
  assert.ok(fresh.statuses.has("pi-context-preset"));
});

test("preset Extensions switches to an allowlist without changing global settings", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-allowlist-menu-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const app = setup(dir);
  const preset = { name: "Manager", models: ["test/model"], agents: "off", rules: [], disabled: [], disabledExtensions: [] };
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  await app.emit("session_start");
  app.previewKeys("\r", "\t", "\t", "a", "\x13");
  await app.command();
  const [saved] = (await loadPreferences(path)).presets!;
  assert.ok("agents" in saved && saved.allowedExtensions?.includes("builtin:codemode"));
  assert.ok(app.menus.some(s => s.includes("Use allowlist")));
  assert.ok(app.menus.some(s => s.includes("Use denylist")));
  assert.ok(app.statuses.has("pi-context-preset"));
  app.ctx.reload = async () => {
    currentLoadout().allowed = saved.allowedExtensions;
    await app.emit("session_start");
  };
  app.previewKeys("\r");
  await app.command();
  assert.ok(!app.statuses.has("pi-context-preset"));
  Object.assign(app.ctx, { model: { provider: "other", id: "model" } });
  await app.emit("model_select");
  assert.ok(app.statuses.has("pi-context-preset"));
  await assert.rejects(readFile(join(dir, "settings.json")), { code: "ENOENT" });
});

test("a rule change that breaks an exclusion warns, and undo restores it", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-changed-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const system = "<tools>\n</tools>\n\n<rules>\n- Base\n</rules>\n\n<docs>\n</docs>";
  const disabled = flatten(branches([{ role: "system", content: system }])).filter(node => node.raw.startsWith("<rules>")).map(node => node.exclusion);
  assert.equal(disabled.length, 1);
  const preset = { name: "Quiet", models: ["test/model"], agents: "original", rules: [], disabled, disabledExtensions: [],
    knownBundledRules: instructionLibrary().rules.map(rule => rule.id) };
  const path = join(dir, "context-settings.json");
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  const app = setup(dir);
  app.ctx.getSystemPrompt = () => system;
  await app.emit("session_start");
  const down = "\x1b[B";
  // Turn on the first rule, look at Startup, then undo from there.
  app.previewKeys("\r", "\t", "\r", down, " ", "\x1b[Z", "z", "\x1b", "\x1b");
  await app.command();
  // An excluded rule adds its own warning.
  const mixed = setup(dir);
  const rule = instructionLibrary().groups[0].rules.find(rule => rule.choices.length === 1)!;
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [{ ...preset, bundledRules: [rule.id],
    disabled: [...disabled, { source: "section:rules", text: `- ${rule.choices[0].text}\n`, occurrence: 0, count: 1 }] }] }));
  mixed.ctx.getSystemPrompt = () => system;
  await mixed.emit("session_start");
  mixed.previewKeys("\r", "\t", "\x1b", "\x1b");
  await mixed.command();
  assert.match(mixed.lastView("Instructions"), /⚠ 1 rule is on but not sent[^]*⚠ Exclusion no longer applies: Rules changed/);
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [preset] }));

  const again = setup(dir);
  again.ctx.getSystemPrompt = () => system;
  await again.emit("session_start");
  // Exclude the changed Rules, restore them, then save.
  again.previewKeys("\r", "\t", "\r", down, " ", "\x1b[Z", down, down, " ", " ", "\x13");
  await again.command();
  assert.match(again.menus.find(screen => /› +▸ Rules +━/.test(screen))!, /≈ 30 tokens/);
  assert.ok(again.menus.filter(screen => /› +▸ Rules +━/.test(screen)).every(screen => !screen.includes("no longer applies")));
  const [kept] = (await loadPreferences(path)).presets!;
  assert.ok("disabled" in kept);
  assert.deepEqual(kept.disabled, disabled, "restoring keeps the older exclusion");
  const warned = app.menus.filter(screen => /Exclusion no longer applies: Rules changed, ≈ \d+ tokens sent again/.test(screen));
  assert.ok(warned.some(screen => screen.includes("[Instructions]") && /1 rule turned on\./.test(screen) && /z undo/.test(screen)));
  assert.ok(warned.some(screen => screen.includes("[Startup]") && /Rules +⚠ Sent again/.test(screen)));
  const undone = app.menus.find(screen => /Undone: .*1 rule turned on\./.test(screen))!;
  assert.match(undone, /Rules +Excluded/);
  assert.doesNotMatch(undone, /no longer applies|Unsaved|z undo/);
});

test("a preset can be used from its row, and later saves offer one reload per extension change", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-use-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const probe = join(dir, "probe.ts");
  const preset = { name: "Lean", models: [], agents: "auto", rules: "auto", disabled: [], disabledExtensions: [probe] };
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  const app = setup(dir);
  await app.emit("session_start");
  const prompts: string[] = [];
  app.ctx.ui.select = async (prompt: string, choices: string[]) => {
    prompts.push(prompt);
    return choices.find(choice => choice === "Later" || choice === "Use for test/model") ?? choices[0];
  };
  const down = "\x1b[B";
  app.previewKeys("\x1b[H", down, "u", "\r", "\x1b[F", "\r", "\x13", "\x1b");
  app.ctx.ui.editor = async () => "read";
  await app.command();
  assert.match(app.menus.join("\n"), /› +Lean[^]*u use for test\/model/);
  const [saved] = (await loadPreferences(path)).presets!;
  assert.ok("agents" in saved);
  assert.deepEqual(saved.models, ["test/model"]);
  assert.deepEqual(saved.launchTools, ["read"]);
  assert.deepEqual(prompts.filter(prompt => prompt.startsWith("Reload")),
    ["Reload to apply extension changes from Lean?\nNewly excluded: probe\nEvery new session loads it again until you reload there.\nCapture resets in this session. Your conversation stays."]);
  assert.match(app.menus.at(-1)!, /Apply extension changes +Reload required/);
});

test("Apply extension changes can also turn the extensions off for all models, unless that can't be undone in one step", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-reload-all-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "extensions"));
  const probe = join(dir, "extensions", "probe.ts");
  await writeFile(probe, "export default () => {};");
  const settings = join(dir, "settings.json");
  const write = (lists: object) => writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [
    { name: "Lean", models: ["test/model"], agents: "original", rules: [], disabled: [], disabledExtensions: [], ...lists }] }));
  const everywhere = "Reload and turn off for all models…";
  const open = async (answers: string[]) => {
    const app = setup(dir);
    const asked: { prompt: string; choices: string[] }[] = [];
    let reloads = 0;
    app.ctx.reload = async () => { reloads++; };
    app.ctx.ui.select = async (prompt, choices) => { asked.push({ prompt, choices }); return answers.shift(); };
    await app.emit("session_start");
    app.previewKeys("\x1b[H", "\r");
    await app.command();
    return { asked, reloads };
  };
  await write({ disabledExtensions: [probe] });
  const cancelled = await open([everywhere, "Cancel"]);
  assert.match(cancelled.asked[0].prompt, /Newly excluded: probe\nEvery new session loads it again/);
  assert.match(cancelled.asked[1].prompt, /To undo: Presets → a → Restore previous extension settings\nDisable: /);
  assert.equal(cancelled.reloads, 0);
  await assert.rejects(stat(settings), /ENOENT/);
  assert.equal((await open([everywhere, "Disable globally"])).reloads, 1);
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")).extensions, ["-extensions/probe.ts"]);

  // An earlier global change can still be restored.
  await writeFile(settings, JSON.stringify({ piContextExtensionUndo: [{ pattern: "extensions/other.ts", path: join(dir, "other.ts") }] }));
  assert.deepEqual((await open(["Later"])).asked[0].choices, ["Reload now", "Later"]);
  await rm(settings);
  await write({ allowedExtensions: [] });
  const allowlist = (await open(["Later"])).asked[0];
  assert.deepEqual(allowlist.choices, ["Reload now", "Later"]);
  assert.match(allowlist.prompt, /Every new session loads the other extensions again/);
});

test("rules that are on but excluded in Startup are marked as not sent", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-unsent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { rules } = instructionLibrary();
  const [first, second] = rules.filter(rule => rule.choices.length === 1 && rule.id.startsWith("development/"));
  await mkdir(join(dir, "model-rules"));
  await writeFile(join(dir, "model-rules", "sent.md"), "- Sent\n- Not sent");
  await writeFile(join(dir, "model-rules", "unsent.md"), "- Not sent");
  await writeFile(join(dir, "model-rules", "empty.md"), "");
  const system = "<tools>\n</tools>\n\n<rules>\n- Base\n</rules>\n\n<docs>\n</docs>";
  const disabled = [first.choices[0].text, "Not sent"].map(text => ({ source: "section:rules", text: `- ${text}\n`, occurrence: 0, count: 1 }));
  // The same line in another source does not affect the rule.
  disabled.push({ source: "message:note", text: "- " + second.choices[0].text, occurrence: 0, count: 1 });
  const preset = { name: "Quiet", models: ["test/model"], agents: "original", rules: ["empty.md", "sent.md", "unsent.md"], disabled, disabledExtensions: [],
    bundledRules: [first.id, second.id], knownBundledRules: rules.map(rule => rule.id) };
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  const app = setup(dir);
  app.ctx.getSystemPrompt = () => system;
  await app.emit("session_start");
  app.previewKeys("\r", "\t", "\r", "\x1b[B", "\x1b", "\x1b");
  await app.command();
  const view = app.menus.filter(menu => menu.includes("[Instructions]")).join("\n");
  assert.match(view, /⚠ 2 rules are on but not sent: excluded in Startup\./);
  assert.match(view, /▾ Development.*⚠ 2\/\d+/);
  assert.match(view, new RegExp(first.label + ".*⚠ Not sent"));
  assert.match(view, new RegExp(second.label + ".*● On"));
  assert.match(view, /empty\.md.*● On/);

  assert.match(view, / sent\.md.*● On/);
  assert.match(view, / unsent\.md.*⚠ Not sent/);

  // A custom prompt keeps both copies of a rule. One of them is still sent.
  await writeFile(join(dir, "model-rules", "sent.md"), "- Not sent");
  app.ctx.getSystemPrompt = () => "Custom";
  app.ctx.getSystemPromptOptions = () => ({ cwd: dir, customPrompt: "Custom" });
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [
    { ...preset, bundledRules: [], disabled: [{ source: "section:model_rules", text: "- Not sent\n", occurrence: 0, count: 2 }] }] }));
  app.previewKeys("\r", "\t", "\x1b", "\x1b");
  await app.command();
  assert.match(app.menus.findLast(menu => menu.includes("[Startup]"))!, /Partial/);
  assert.doesNotMatch(app.lastView("Instructions"), /[Nn]ot sent/);

  await writeFile(join(dir, "model-rules", "sent.md"), "Invalid");
  app.previewKeys("\r", "\t", "\x1b", "\x1b");
  await app.command();
  assert.match(app.lastView("Instructions"), /⚠ Rule files not applied: sent\.md:1[^]* unsent\.md.*⚠ Not sent/);
});

test("an offered reload asks again if the active preset's extensions change while the prompt is open", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-reload-offer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const write = (name: string, models: string[]) => writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [
    { name: "Lean", models, agents: "auto", rules: "auto", disabled: [], disabledExtensions: [join(dir, name)] }] }));
  await write("first.ts", []);
  const app = setup(dir);
  await app.emit("session_start");
  const prompts: string[] = [];
  app.ctx.ui.select = async (prompt: string, choices: string[]) => {
    prompts.push(prompt.split("\n")[1]);
    if (prompts.length === 1) {
      await write("second.ts", ["test/model"]);
      await app.emit("model_select");
    }
    return choices[0];
  };
  const reloaded: number[] = [];
  app.ctx.reload = async () => { reloaded.push(prompts.length); };
  app.previewKeys("\x1b[H", "\x1b[B", "u");
  await app.command();
  assert.deepEqual(prompts, ["Newly excluded: first", "Newly excluded: second"]);
  assert.deepEqual(reloaded, [2]);
});

test("the reload warning remains when returning to Default clears the preset delta", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-pending-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "probe.ts");
  const app = setup(dir);
  const [root] = branches([{ role: "system", content: app.ctx.getSystemPrompt() }]);
  const preset = { name: "Full", models: ["test/model"], agents: "auto", rules: "auto", disabled: [], disabledExtensions: [path] };
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [root.exclusion], presets: [preset] }));
  await app.emit("session_start");
  assert.equal(app.statuses.get("pi-context-preset"), "⚠ /pi-context · reload extensions");
  assert.equal(otherFields(app.statuses.get("pi-context")), "󰌨 Full 0 tok (0%)");
  app.ctx.reload = async () => {
    currentLoadout().disabled.push(path);
    await app.emit("session_start");
  };
  app.previewKeys("\r");
  await app.command();
  assert.ok(!app.statuses.has("pi-context-preset"));
  Object.assign(app.ctx, { model: { provider: "other", id: "model" } });
  await app.emit("model_select");
  assert.equal(app.statuses.get("pi-context-preset"), "⚠ /pi-context · reload extensions");
  assert.equal(otherFields(app.statuses.get("pi-context")), undefined);
});

test("only clicks on the rendered context meters dispatch the Live tab", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-footer-click-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const footer = { tokensUsed: true, windowSize: true, percentUsed: true, usageBar: true };
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], footer }));
  const app = setup(dir);
  app.ctx.getContextUsage = () => ({ tokens: 96000, contextWindow: 128000, percent: 75 });
  app.ctx.sessionManager = SessionManager.inMemory();
  const native: Component = new FooterComponent({ ...app.ctx, state: {} } as unknown as AgentSession, {
    getGitBranch: () => null, getExtensionStatuses: () => app.statuses,
    getAvailableProviderCount: () => 1, onBranchChange: () => () => {},
  });
  app.footer.addChild(native);
  const prompt = { getText: () => "", onSubmit() {}, render: () => [], invalidate() {} };
  app.editorSlot.addChild(prompt);
  await app.emit("session_start");
  const usage = app.statuses.get("pi-context")!.split("\u2063")[1];
  assert.ok(usage);
  const other = "\x1b[32m中文\x1b[0m " + usage;
  app.statuses.set("other", other);
  app.statuses.set("zzz", "another status");
  const click = (x: number, y: number, width = 100, button = "left") =>
    native.handleMouse?.({ type: "click", button, x, y, width } as TuiMouseEvent);
  click(1, 1);
  assert.deepEqual(app.requests, [], "never send the command as a prompt if it is unavailable");
  app.commands.push({ name: "pi-context", source: "extension" });
  const start = visibleWidth(other + " ");
  const end = start + visibleWidth(usage);
  app.editorSlot.clear();
  app.editorSlot.addChild(new Container());
  assert.equal(click(1, 1), undefined, "do not replace a native dialog");
  assert.equal(click(start, 2), undefined);
  app.editorSlot.clear();
  app.editorSlot.addChild(prompt);
  for (const x of [5, start - 1, end]) assert.equal(click(x, 2), undefined);
  assert.equal(click(start, 2, 100, "right"), undefined);
  assert.equal(click(0, 0), undefined);
  assert.equal(click(12, 1), undefined, "auto indicator");
  assert.equal(click(start + 18, 2, start + 20), undefined, "ellipsis");
  assert.deepEqual(app.requests, []);
  for (const x of [start, start + 14, end - 1]) assert.ok(click(x, 2)?.handled);
  assert.ok(click(start, 2, start + 20)?.handled);
  assert.ok(click(1, 1)?.handled);
  assert.deepEqual(app.requests, Array(5).fill("/pi-context live"));

  // A later extension can wrap Pi's footer, insert a UUID row and compact the usage.
  const wrapped = Object.create(native);
  wrapped.render = () => ["cwd", "uuid", "stats", "Min \u2063118.5k\u2063 │ Review"];
  app.footer.clear();
  app.footer.addChild(wrapped);
  assert.equal(click(4, 2), undefined);
  assert.equal(click(3, 3), undefined);
  assert.equal(click(10, 3), undefined);
  assert.ok(click(4, 3)?.handled);
  assert.ok(click(9, 3)?.handled);
  assert.deepEqual(app.requests, Array(7).fill("/pi-context live"));
  app.previewKeys("\t");
  await Promise.all([app.command("live"), app.command("live")]);
  assert.equal(app.menus.length, 3, "a second click during setup must not open a second menu");
  assert.match(app.menus[0], /\[Live\][\s\S]*96,000 \/ 111,616 tokens/);
  assert.match(app.menus[1], /\[Settings\]/);
  await app.command();
  assert.match(app.menus[3], /\[Presets\]/, "the menu can be reopened after closing");
  await app.emit("session_shutdown");
  assert.equal(native.handleMouse, undefined);

  // The opposite installation order must not disable either target.
  const prior = (event: TuiMouseEvent) => event.x === 14 ? { handled: true } : undefined;
  wrapped.handleMouse = prior;
  const meter = createFooter(join(dir, "context-settings.json"), () => app.settings);
  let opens = 0;
  const widget = meter.clicks({ children: [app.editorSlot, new Container(), app.footer] } as any, () => opens++, app.ctx);
  for (const x of [4, 14]) assert.ok(wrapped.handleMouse({ type: "click", x, y: 3, button: "left", width: 50 })?.handled);
  assert.equal(opens, 1);
  assert.ok("dispose" in widget);
  widget.dispose();
  assert.equal(wrapped.handleMouse, prior);
});

// Every status ends with the compaction count, zero in tests about the other fields.
function otherFields(status = "") {
  return status.replace(/ ?\u2061{0,2}󰡍 0\u2061?$/, "") || undefined;
}

test("clicking the Press icon switches auto-compaction for this session only", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-compact-click-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // A session with its own manager, as Pi opens it. Project settings must not block the switch.
  const open = async (sessionManager = SessionManager.inMemory()) => {
    const pi = SettingsManager.inMemory({ compaction: { enabled: true } });
    const app = setup(dir);
    app.pi.getSettings = () => pi.getSettings();
    app.pi.appendEntry = (type: string, data: unknown) => { sessionManager.appendCustomEntry(type, data); };
    app.ctx.sessionManager = sessionManager;
    app.ctx.ui.theme.fg = (color: string, text: string) => color === "dim" ? "\x1b[2m" + text + "\x1b[22m" : text;
    const native: Component = new FooterComponent({ ...app.ctx, state: {} } as unknown as AgentSession, {
      getGitBranch: () => null, getExtensionStatuses: () => app.statuses,
      getAvailableProviderCount: () => 1, onBranchChange: () => () => {},
    });
    app.footer.addChild(native);
    app.editorSlot.addChild({ getText: () => "", onSubmit() {}, render: () => [], invalidate() {} } as Component);
    await app.emit("session_start");
    t.after(() => app.emit("session_shutdown"));
    const click = (x: number, button = "left") => native.handleMouse?.({ type: "click", button, x, y: 2, width: 80 } as TuiMouseEvent);
    const status = () => app.statuses.get("pi-context")!;
    /** Pi's checks, its footer label and our icon must agree. */
    const enabled = () => {
      const value = pi.getCompactionSettings().enabled;
      assert.equal(pi.getCompactionEnabled(), value);
      assert.equal(native.render(80)[1].includes("(auto)"), value);
      if (app.statuses.has("pi-context")) assert.equal(!status().includes("\x1b[2m"), value);
      return value;
    };
    return { app, pi, click, status, enabled };
  };
  const sessionManager = SessionManager.inMemory();
  const { app, pi, click, status, enabled } = await open(sessionManager);
  const width = visibleWidth(status());
  assert.equal(footerText(status()), "󰡍 0");
  assert.doesNotMatch(status(), /[\u2062\u2064]/, "Pi Child and Pi Job claim clicks after these markers");
  assert.equal(click(width), undefined);
  assert.equal(click(0, "right"), undefined);
  assert.equal(enabled(), true);
  assert.ok(click(0)?.handled);
  assert.equal(enabled(), false);
  assert.equal(pi.getGlobalSettings().compaction?.enabled, true, "the saved setting is unchanged");
  assert.equal((await open()).enabled(), true, "another session keeps the saved setting");
  assert.equal((await open(sessionManager)).enabled(), false, "a resumed session keeps its choice");
  assert.equal(visibleWidth(status()), width);
  assert.ok(click(width - 1)?.handled);
  assert.equal(enabled(), true);
  assert.deepEqual([app.notices, app.requests], [[], []]);
  click(0);
  pi.setCompactionEnabled(true);
  await app.emit("session_tree");
  assert.equal(enabled(), true, "a later change in /settings applies here too");
  assert.equal((await open(sessionManager)).enabled(), true);
  app.statuses.delete("pi-context");
  app.statuses.set("aaa", "A\u2061B");
  await app.emit("session_tree");
  assert.equal(click(1), undefined, "another status can contain the marker");
  assert.equal(enabled(), true);
});

function footerText(text: string) {
  return stripVTControlCharacters(text).replaceAll("\u00a0", " ").replaceAll("\u2060", "").replaceAll("\u2061", "");
}

test("the footer counts only saved compactions on the active branch, even without a usage meter", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-compactions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = setup(dir);
  const session = SessionManager.inMemory();
  app.ctx.sessionManager = session;
  const status = () => footerText(app.statuses.get("pi-context")!);
  const root = session.appendMessage({ role: "user", content: "first", timestamp: 1 });
  await app.emit("session_start");
  assert.equal(status(), "󰡍 0");
  await app.emit("session_compact_failed", { aborted: true });
  assert.equal(status(), "󰡍 0");
  session.appendCompaction("first summary", root, 20000);
  await app.emit("session_compact", { reason: "manual" });
  assert.equal(status(), "󰡍 1");
  const next = session.appendMessage({ role: "user", content: "next", timestamp: 2 });
  const tip = session.appendCompaction("second summary", next, 30000);
  await app.emit("session_compact", { reason: "threshold" });
  await app.emit("agent_settled");
  assert.equal(status(), "󰡍 2");
  session.branch(root);
  await app.emit("session_tree");
  assert.equal(status(), "󰡍 0");
  // Boundary drafts commit after turn_end, without a session_compact event.
  await app.emit("turn_end");
  session.appendCompaction("boundary summary", root, 20000);
  await app.emit("agent_settled");
  assert.equal(status(), "󰡍 1");
  session.branch(tip);
  await app.emit("session_tree");
  assert.equal(status(), "󰡍 2");

  const path = join(dir, "context-settings.json");
  const footer = { tokensUsed: true, windowSize: true };
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], footer }));
  const resumed = setup(dir);
  resumed.ctx.sessionManager = session;
  resumed.ctx.getContextUsage = () => ({ tokens: null, contextWindow: 128000, percent: null });
  t.after(() => resumed.emit("session_shutdown"));
  await resumed.emit("session_start", { reason: "resume" });
  const meter = () => footerText(resumed.statuses.get("pi-context")!);
  assert.equal(meter(), "   — / 112k 󰡍 2");
  resumed.previewKeys("\x1b[Z", "\x1b[F", " ");
  await resumed.command();
  assert.equal(meter(), "   — / 112k");
  assert.deepEqual((await loadPreferences(path)).footer, { ...footer, compactions: false });
});

test("bottom bar toggles persist independently of presets and update live usage on Default", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-footer-settings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const preset = { name: "Focus", models: ["test/model"], agents: "original", rules: [], disabled: [], disabledExtensions: [] };
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [preset], editor: "vim" }));
  const app = setup(dir);
  const status = () => otherFields(app.statuses.get("pi-context"));
  app.ctx.getContextUsage = () => ({ tokens: 42300, contextWindow: 128000, percent: 33.046875 });
  await app.emit("session_start");
  assert.equal(status(), "󰌨 Focus 0 tok (0%)");
  const down = "\x1b[B";
  app.previewKeys("\x1b[Z", " ", down, down, "\r", down, down, " ", down, " ", down, " ", down, " ");
  await app.command();
  assert.match(app.menus[1], /PRESET +Current +Show[\s\S]*Tokens used +42k +○ Off[\s\S]*Context limit +112k +○ Off/);
  assert.match(app.lastView("Settings"), /Usage bar +━━━━━······· +● On[\s\S]*r restore defaults/);
  assert.equal(footerText(status()!), "Focus 0% ━━━━━·······  42k / 112k ( 37.9%)");
  const saved = { icon: false, tokenDelta: false, tokensUsed: true, windowSize: true, percentUsed: true, usageBar: true };
  assert.deepEqual(await loadPreferences(path), { version: 1, disabled: [], presets: [preset], footer: saved, editor: "vim" });
  await savePreferences(path, [], "code");
  const resumed = setup(dir);
  resumed.ctx.getContextUsage = app.ctx.getContextUsage;
  await resumed.emit("session_start");
  assert.equal(otherFields(resumed.statuses.get("pi-context")), status());
  app.settings.compaction = { reserveTokens: 8000, modelOverrides: { "test/model": { reserveTokens: 28000 } } };
  await app.emit("turn_end");
  assert.equal(footerText(status()!), "Focus 0% ━━━━━·······  42k / 100k ( 42.3%)");
  app.ctx.model = { ...app.ctx.model!, id: "other" };
  await app.emit("model_select");
  assert.equal(footerText(status()!), "━━━━········  42k / 120k ( 35.3%)");
  app.settings.compaction.enabled = false;
  await app.emit("turn_end");
  assert.equal(footerText(status()!), "━━━━········  42k / 128k ( 33.0%)");
  app.settings.compaction = { reserveTokens: -1 };
  await app.emit("turn_end");
  assert.equal(footerText(status()!), "━━━━········  42k / 128k ( 33.0%)");
  delete app.settings.compaction;
  app.ctx.model = undefined;
  await app.emit("model_select");
  assert.equal(footerText(status()!), "━━━━━·······  42k / 112k ( 37.9%)");
  app.ctx.getContextUsage = () => ({ tokens: 64000, contextWindow: 128000, percent: 50 });
  await app.emit("turn_end");
  assert.equal(footerText(status()!), "━━━━━━━·····  64k / 112k ( 57.3%)");
  app.ctx.getContextUsage = () => ({ tokens: null, contextWindow: 128000, percent: null });
  await app.emit("session_compact");
  assert.equal(footerText(status()!), "   — / 112k");
  app.ctx.getContextUsage = () => ({ tokens: 0, contextWindow: 128000, percent: 0 });
  await app.emit("agent_settled");
  assert.equal(footerText(status()!), "············    0 / 112k (  0.0%)");
  app.previewKeys("\x1b[Z", "r");
  await app.command();
  assert.equal(status(), undefined);
  assert.deepEqual(await loadPreferences(path), { version: 1, disabled: [], presets: [preset], editor: "code" });
});

test("bottom bar ignores invalid fields and does not apply a failed save", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-footer-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const footer = { tokensUsed: "yes", percentUsed: true, usageBar: 1 };
  const content = JSON.stringify({ version: 1, disabled: [], footer });
  await writeFile(path, content);
  await writeFile(path + ".lock", "");
  const app = setup(dir);
  app.ctx.getContextUsage = () => ({ tokens: 3000, contextWindow: 10000, percent: 30 });
  await app.emit("session_start");
  app.previewKeys("\x1b[Z", "r");
  await app.command();
  assert.match(app.notices.join(" "), /Preferences are busy/);
  assert.equal(footerText(otherFields(app.statuses.get("pi-context"))!), " 30.0%");
  assert.equal(await readFile(path, "utf8"), content);
  app.ctx.getContextUsage = () => undefined;
  await app.emit("turn_end");
  assert.equal(otherFields(app.statuses.get("pi-context")), undefined);
});

test("Pi's auto-compact toggle repaints the meter both idle and during a turn", t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { ctx, statuses, settings, sessionEntries } = setup();
  const footer = createFooter("unused", () => settings);
  t.after(() => footer.shutdown());
  let reads = 0;
  ctx.getContextUsage = () => {
    reads++;
    return { tokens: 140000, contextWindow: 272000, percent: 51.47 };
  };
  const status = () => footerText(otherFields(statuses.get("pi-context"))!);
  footer.configure({ windowSize: true });
  footer.update(ctx);
  assert.equal(status(), "256k limit");
  settings.compaction = { enabled: false };
  t.mock.timers.tick(1500);
  assert.equal(status(), "272k limit");
  assert.equal(reads, 1, "the limit-only toggle reuses the current window");
  footer.configure({ windowSize: true, tokensUsed: true, percentUsed: true, usageBar: true });
  footer.update(ctx);
  assert.equal(status(), "━━━━━━······ 140k / 272k ( 51.5%)");
  ctx.isIdle = () => false;
  sessionEntries.push({ type: "message", data: "tool call" });
  settings.compaction.enabled = true;
  t.mock.timers.tick(500);
  assert.equal(status(), "━━━━━━━····· 140k / 256k ( 54.8%)");
  assert.equal(reads, 2, "a settings-only refresh does not rebuild partial context");
  ctx.isIdle = () => true;
  t.mock.timers.tick(1000);
  assert.equal(reads, 3, "the pending leaf refreshes once when idle");
});

test("idle bash output refreshes the footer once without a model turn", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-footer-bash-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], footer: { tokensUsed: true } }));
  const app = setup(dir);
  const session = SessionManager.inMemory();
  app.ctx.sessionManager = session;
  let reads = 0;
  app.ctx.getContextUsage = () => {
    reads++;
    return { tokens: session.getLeafId() ? 4000 : 0, contextWindow: 128000, percent: 0 };
  };
  t.mock.timers.enable({ apis: ["setInterval"] });
  await app.emit("session_start");
  assert.equal(footerText(otherFields(app.statuses.get("pi-context"))!), "   0 tok");
  const bash = { role: "bashExecution" as const, command: "echo test", output: "test", exitCode: 0,
    cancelled: false, truncated: false, timestamp: 1 };
  session.appendMessage(bash);
  t.mock.timers.tick(1000);
  assert.equal(footerText(otherFields(app.statuses.get("pi-context"))!), "  4k tok");
  t.mock.timers.tick(1000);
  assert.equal(reads, 2);
  await app.emit("session_shutdown");
  session.appendMessage(bash);
  t.mock.timers.tick(1000);
  assert.equal(reads, 2);
});

test("shutdown cancels a pending first-request recount before it projects with a stale context", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-recount-shutdown-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const preset = { name: "Focus", models: ["test/model"], agents: "original", rules: [], disabled: [], disabledExtensions: [] };
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  const app = setup(dir);
  await app.emit("session_start");
  const messages = [{ role: "system", content: app.ctx.getSystemPrompt() }];
  let loads = 0;
  app.ctx.getSystemPromptOptions = () => { loads++; return { cwd: dir }; };
  const pending = app.emit("context_with_system", { messages });
  assert.equal(loads, 2, "preset and baseline profile loads have started");
  await app.emit("session_shutdown");
  app.ctx.getSystemPrompt = () => { throw new Error("Stale extension context"); };
  assert.deepEqual((await pending).messages, messages);
  assert.deepEqual(app.notices, []);
  assert.equal(loads, 2);
});

const contextLog = (dir: string) => join(dir, "state", "pi-context", "context-log");

async function logEntries(dir: string) {
  const names = (await readdir(contextLog(dir), { recursive: true })).filter(name => name.endsWith(".json"));
  return Promise.all(names.map(async name => JSON.parse(await readFile(join(contextLog(dir), name), "utf8"))));
}

async function changeLog(dir: string) {
  const entries = await logEntries(dir);
  assert.equal(entries.length, 1);
  return entries[0];
}

test("alternating print reviews compare prompts and tools only within their own variant", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-history-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let run = 0;
  async function review(files: boolean, preamble: string, description = "Inspect") {
    run++;
    const worker = JSON.stringify({ files, head: "revision-" + run });
    const app = setup(dir, [], { PI_REVIEW_WORKER: worker });
    Object.assign(app.ctx, { mode: "print" });
    app.ctx.sessionManager.getSessionId = () => "review-" + run;
    await app.emit("session_start");
    await app.emit("before_agent_start", { systemPrompt: "", systemPromptOptions: {} });
    const toolsAdded = [{ name: "read", description, parameters: {} }];
    await app.emit("context_with_system", { messages: [{ role: "system", content: "", sections: { preamble }, toolsAdded, timestamp: 1 }] });
  }
  for (let i = 0; i < 3; i++) {
    await review(false, "Alpha");
    await review(true, "Beta");
  }
  assert.deepEqual((await logEntries(dir)).map(e => [e.variant, e.event]).sort(), [
    ["review:code", "first"], ["review:files", "first"]]);

  await review(false, "Gamma");
  await review(true, "Beta", "Inspect carefully");
  const entries = await logEntries(dir);
  assert.equal(entries.length, 4);
  assert.deepEqual(entries.filter(e => e.event === "changed").map(e => [e.variant, e.changes]).sort(), [
    ["review:code", [{ part: "preamble", removed: ["Alpha"], added: ["Gamma"] }]],
    ["review:files", [{ part: "tool:read", removed: ["Inspect"], added: ["Inspect carefully"] }]]]);
});

test("the change log records filtered context, and a log failure never blocks requests", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-history-hook-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const messages = [{ role: "system", content: "Drop\nKeep\n", timestamp: 1 }];
  const disabled = [branches(messages)[0].children[0].exclusion];
  const preset = { name: "Lean", models: ["test/model"], rules: [], agents: "original", disabledExtensions: [], disabled };
  await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
  const app = setup(dir);
  await app.emit("session_start");
  await app.emit("before_agent_start", { systemPrompt: "", systemPromptOptions: {} });
  await app.emit("context_with_system", { messages });
  const { time, ...entry } = await changeLog(dir);
  assert.ok(Date.parse(time));
  assert.deepEqual(entry, { event: "first", model: "test/model", preset: "Lean", mode: "tui", session: "session", cwd: tmpdir(),
    changes: [{ part: "base prompt", added: ["Keep"], removed: [] }], context: { "base prompt": "Keep" } });

  await rm(contextLog(dir), { recursive: true });
  await writeFile(contextLog(dir), "not a folder");
  const failing = setup(dir);
  await failing.emit("session_start");
  await failing.emit("before_agent_start", { systemPrompt: "", systemPromptOptions: {} });
  for (const content of ["One", "Two"]) {
    const next = [{ role: "system", content, timestamp: 1 }];
    assert.deepEqual((await failing.emit("context_with_system", { messages: next })).messages, next);
  }
  assert.equal(failing.notices.filter(notice => notice.includes("Could not log context changes")).length, 1);
});

test("late footer saves cannot restart a shutdown watcher or access a stale context", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-footer-shutdown-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { ctx, settings } = setup(dir);
  const footer = createFooter(join(dir, "context-settings.json"), () => settings);
  t.mock.timers.enable({ apis: ["setInterval"] });
  footer.start();
  const saving = footer.panel(ctx).items.find(item => item.id === "tokensUsed")!.space!();
  footer.shutdown();
  const stale = () => { throw new Error("Stale extension context"); };
  for (const key of ["sessionManager", "mode", "ui"]) Object.defineProperty(ctx, key, { get: stale });
  await saving;
  footer.update(ctx, { name: "Late", difference: 0, percent: 0 });
  t.mock.timers.tick(1000);

  const next = setup(dir).ctx;
  footer.start();
  footer.update(next);
  for (const key of ["sessionManager", "ui"]) Object.defineProperty(next, key, { get: stale });
  t.mock.timers.tick(1000);
});

test("fullscreen selection highlights the Kitty status without moving its click targets", t => {
  setCapabilities({ ...textTerminal, images: "kitty" });
  const { ctx, statuses, settings } = setup();
  const session = SessionManager.inMemory();
  ctx.sessionManager = session;
  const root = session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
  session.appendCompaction("summary", root, 20000);
  ctx.getContextUsage = () => ({ tokens: 38000, contextWindow: 288384, percent: 13 });
  const bottom = new Container();
  bottom.addChild(new FooterComponent({ ...ctx, state: {} } as unknown as AgentSession, {
    getGitBranch: () => null, getExtensionStatuses: () => statuses,
    getAvailableProviderCount: () => 1, onBranchChange: () => () => {},
  }));
  let send!: (data: string) => void;
  let copied = "";
  const screen = new TuiAltScreen({
    columns: 80, rows: 25, start(input) { send = input; }, kittyProtocolActive: false,
    write() {}, hideCursor() {}, showCursor() {}, stop() {}, async drainInput() {}, moveBy() {},
    clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
  }, false, undefined, { copyOnSelect: true, async copySelection(text) { copied = text; return true; } });
  const editor = new Container();
  editor.addChild(Object.assign(new Container(), { getText: () => "", onSubmit() {} }));
  screen.children.push(editor, new Container(), bottom);
  screen.setLayoutRoot(new VStack([{ component: new ScrollView(new Container(), { primary: true }), basis: 0, grow: 1 }, ...screen.children]));
  const footer = createFooter("unused", () => settings);
  const open = t.mock.fn();
  const widget = footer.clicks(screen, open, ctx);
  t.after(() => { screen.stop(); if ("dispose" in widget) widget.dispose(); footer.shutdown(); });
  footer.configure({ tokensUsed: true, windowSize: true });
  footer.restoreBranch(session.getBranch());
  footer.update(ctx, { name: "Min", difference: 0, percent: 0 });
  screen.start();
  function row() {
    screen.renderNow();
    return screen.getScreenLines().at(-1)!;
  }
  const initial = row();
  assert.ok(initial.includes("\x1b_G"));
  const line = stripTerminalSequences(initial);
  const usage = "38k / 272k";
  assert.ok(line.includes(usage));
  const x = visibleWidth(line.slice(0, line.indexOf(usage))) + 1;
  const end = x + usage.length - 1;
  send(`\x1b[<0;${x};25M`);
  send(`\x1b[<32;${end};25M`);
  const selected = row();
  assert.ok(!selected.includes("\x1b_G") && selected.includes("\x1b[7m"));
  assert.equal(visibleWidth(selected), visibleWidth(initial));
  send(`\x1b[<0;${end};25m`);
  assert.equal(copied, usage);
  assert.equal(open.mock.callCount(), 0);
  send(`\x1b[<0;${x};25M`);
  send(`\x1b[<0;${x};25m`);
  assert.equal(open.mock.callCount(), 1);
  assert.ok(row().includes("\x1b_G"));
});

test("Kitty removes both placements on branch changes and never draws a partial counter", t => {
  setCapabilities({ ...textTerminal, images: "kitty" });
  const { ctx, statuses, settings } = setup();
  const session = SessionManager.inMemory();
  ctx.sessionManager = session;
  const root = session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
  for (let i = 0; i < 12; i++) session.appendCompaction("summary", root, 20000);
  const native = new FooterComponent({ ...ctx, state: {} } as unknown as AgentSession, {
    getGitBranch: () => null, getExtensionStatuses: () => statuses,
    getAvailableProviderCount: () => 1, onBranchChange: () => () => {},
  });
  let output = "";
  const terminal = { columns: 80, rows: 25, hideCursor() {}, write(data: string) { output += data; } };
  const tui = new class extends TuiMainScreen { draw() { this.doRender(); } }(terminal as Terminal);
  tui.addChild(new Container());
  tui.addChild(new Container());
  const bottom = new Container();
  bottom.addChild({ render: () => ["custom footer"], invalidate() {} });
  tui.addChild(bottom);
  const footer = createFooter("unused", () => settings);
  const widget = footer.clicks(tui, () => {}, ctx);
  t.after(() => { if ("dispose" in widget) widget.dispose(); footer.shutdown(); });
  const preset = { name: "Minimal", difference: 0, percent: 0 };
  footer.restoreBranch(session.getBranch());
  footer.update(ctx, preset);
  assert.deepEqual(bottom.render(80), ["custom footer"]);
  bottom.clear();
  bottom.addChild(native);
  tui.draw();
  const ids = [...output.matchAll(/\x1b_G[^;]*,i=(\d+),w=80,h=76,x=(\d+);/g)];
  assert.deepEqual(ids.map(m => m[2]), ["0", "80"]);
  assert.equal(ids[0][1], ids[1][1]);
  assert.ok(output.includes(" 12"));

  statuses.set("zzz", "another extension");
  for (const icon of [true, false]) {
    footer.configure({ icon });
    footer.update(ctx, preset);
    const end = visibleWidth(statuses.get("pi-context")!);
    for (let width = end - 2; width < end + 3; width++) {
      const line = bottom.render(width)[2];
      assert.ok(!line.includes("x=80;"), "no Press placement without both digits");
      assert.ok(visibleWidth(line) <= width);
    }
    const complete = bottom.render(end + 3)[2];
    assert.ok(complete.includes("x=80;") && complete.includes(" 12"));
  }

  output = "";
  statuses.set("aaa", "\x1b_Ga=p,i=1234,c=1,r=1;\x1b\\\u00a0\u2060");
  footer.update(ctx);
  tui.draw();
  assert.ok(output.includes(deleteKittyImage(Number(ids[0][1]))));
  assert.ok(output.includes("i=1234") && !output.includes("x=80;"));
  assert.ok(footerText(output).includes("󰡍  12"));
  const other = statuses.get("aaa")!;
  statuses.delete("aaa");
  statuses.set("zzz", other);
  output = "";
  tui.draw();
  assert.ok(output.includes("i=1234") && !output.includes("x=80;"));
  assert.ok(footerText(output).includes("󰡍  12"));
  statuses.delete("zzz");
  output = "";
  tui.draw();
  assert.ok(output.includes(deleteKittyImage(1234)));
  assert.ok(output.includes("x=80;"));
  footer.configure();
  footer.update(ctx, preset);
  tui.draw();

  output = "";
  settings.compaction = { enabled: false };
  footer.update(ctx, preset);
  tui.draw();
  assert.ok(output.includes("x=160;") && !output.includes("x=80;"), "dimmed Press");

  output = "";
  session.branch(root);
  footer.restoreBranch(session.getBranch());
  footer.update(ctx, preset);
  tui.draw();
  assert.ok(output.includes("x=160;") && output.includes(" 0"));

  output = "";
  footer.configure({ compactions: false });
  footer.update(ctx, preset);
  tui.draw();
  assert.ok(output.includes(deleteKittyImage(Number(ids[0][1]))));
  assert.ok(!output.includes("x=160;"));
  assert.ok(!output.includes("x=80;"));
});

test("presets open first and split preview and tab navigation share selection", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-tabs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = setup(dir);
  app.previewKeys("\r", "p", "\t", "\t", "\t", "p", "\x1b", "\t", "\t", "\t", "\t");
  await app.command();
  const [presets, startup, below, model, extensions, back, restored, closed, capture, live, settings, wrapped] = app.menus;
  assert.equal(wrapped, closed);
  assert.match(settings, /\[Settings\][\s\S]*Bottom bar/);
  assert.match(live, /\[Live\][\s\S]*No messages in context/);
  assert.doesNotMatch(live, /hide preview|↑↓ move/);
  assert.match(presets, /\[Presets\] +Capture +Live +Settings\n/);
  assert.match(presets, /PRESETS.*vs base/);
  assert.match(presets, /Default.*✓ Active.*4 +base/);
  assert.match(presets, /MODEL ASSIGNMENTS[\s\S]*test\/model +Current +Default/);
  assert.match(startup, /Ctrl\+S save as preset/);
  assert.match(startup, /Presets › \[Startup\] +Instructions +Extensions\n/);
  assert.match(startup, /≈ 4 tokens/);
  assert.match(startup, /━━/);
  assert.match(startup, /│.*Startup rules/);
  assert.doesNotMatch(startup, /\n  Startup rules\n/);
  assert.match(below, /\n  Startup rules\n/);
  assert.match(model, /\[Instructions\]/);
  assert.match(model, /SHARED FOLDERS/);
  assert.match(extensions, /\[Extensions\]/);
  assert.match(extensions, /Global Pi settings[\s\S]*after \/reload/);
  assert.match(capture, /\[Capture\]/);
  assert.equal(back, below);
  assert.equal(restored, startup);
});

test("Live uses the active preset and projected messages without editing the session or preset", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-live-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const session = SessionManager.inMemory();
  const system = { role: "system" as const, timestamp: 1, content: "excluded instructions" };
  const disabled = [branches([system])[0].exclusion];
  const preset = { name: "Lean", models: ["test/model"], rules: [], agents: "original", disabled, disabledExtensions: [] };
  const path = join(dir, "context-settings.json");
  const settings = JSON.stringify({ version: 1, disabled: [], presets: [preset] });
  await writeFile(path, settings);
  session.appendMessage(system);
  const old = session.appendMessage({ role: "user", content: "omitted text", timestamp: 2 });
  session.appendContextEdit(old, null);
  session.appendMessage({ role: "user", content: "active request", timestamp: 3 });
  for (const [toolName, text] of [["bash", "A".repeat(400)], ["bash", "B".repeat(400)], ["read", "File contents\x1b[2J".padEnd(600)]]) {
    session.appendMessage({ role: "toolResult", timestamp: 4, content: [{ type: "text", text }],
      toolName, toolCallId: text[0], isError: false });
  }
  const app = setup(dir);
  app.ctx.sessionManager = session;
  app.ctx.getContextUsage = () => ({ tokens: 38889, contextWindow: 272000, percent: 14.297 });
  await app.emit("session_start");
  const before = structuredClone(session.getEntries());
  app.previewKeys("\x1b[Z", "\x1b[Z", "s", "v", "\x1b", "s", "p", " ", "\x13");
  await app.command();
  const [, , live, flat, full, , grouped, hidden] = app.menus;
  assert.match(live, /\[Live\][\s\S]*38,889 \/ 255,616 tokens.*15.2% used/);
  assert.match(live, /Compacts at 255,616\. Pi keeps 16,384 of 272,000 tokens free\./);
  assert.match(live, /▾ Bash \(2\).*200 +56.5%/);
  assert.match(live, /› +AAAA.*100 +28.2%/);
  assert.match(live, /Read-only.*354 estimated tokens/);
  assert.doesNotMatch(live, /Startup \(|Editing preset|save preset|omitted text/);
  assert.match(flat, /LARGEST ENTRIES[\s\S]*Read · File contents.*150 +42.4%/);
  assert.match(full, /File contents\\u001b\[2J/);
  assert.match(grouped, /▾ Read \(1\)[\s\S]*› +File contents/);
  assert.doesNotMatch(hidden, /hide preview/);
  app.settings.compaction = { enabled: false };
  await app.command("live");
  assert.match(app.menus.at(-1)!, /38,889 \/ 272,000 tokens.*14.3% used/);
  assert.doesNotMatch(app.menus.at(-1)!, /Compacts at/);
  assert.deepEqual(session.getEntries(), before);
  assert.equal(app.entries.length, 0);
  assert.equal(await readFile(path, "utf8"), settings);

  // The open tab follows the session, keeps its row, and waits for the reader to close.
  const { custom } = app.ctx.ui;
  app.ctx.ui.custom = (async (factory: any) => {
    app.ctx.ui.custom = custom;
    let closed = false;
    const menu = factory({ requestRender() {}, terminal: { rows: 40, columns: 160 } }, theme, getKeybindings(), () => { closed = true; });
    const view = () => stripVTControlCharacters(menu.render(160).join("\n"));
    const grow = async (event: string, text: string) => {
      session.appendMessage({ role: "toolResult", timestamp: 4, content: [{ type: "text", text }], toolName: "bash", toolCallId: text[0], isError: false });
      await app.emit(event);
    };
    menu.handleInput("\x1b[B");
    assert.match(view(), /› +BBBB/);
    await grow("turn_end", "C".repeat(800));
    assert.match(view(), /▾ Bash \(3\)[^]*CCCC[^]*› +BBBB/);
    menu.handleInput("v");
    await grow("agent_settled", "D".repeat(800));
    assert.match(view(), /Read-only/);
    assert.ok(!closed);
    menu.handleInput("\x1b");
    assert.match(view(), /▾ Bash \(4\)[^]*› +BBBB/);
    session.appendCompaction("Short", session.getLeafId()!, 1000);
    await app.emit("session_compact");
    assert.doesNotMatch(view(), /BBBB/);
    menu.handleInput("\x1b");
  }) as typeof custom;
  await app.command("live");
});

test("export projects a saved preset without changing the active preset, capture or history", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-export-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, "output");
  const app = setup(dir);
  const prompt = "Drop this line\nKeep this line\n";
  app.ctx.getSystemPrompt = () => prompt;
  const parameters = { type: "object", properties: { query: { type: "string" } } };
  const tools = ["lookup", "omit"].map(name => ({ name, description: `Original ${name}`, parameters,
    sourceInfo: { path: join(dir, "extensions", name + ".ts") } }));
  const [keep, omit] = tools.map(tool => tool.sourceInfo.path);
  await mkdir(join(dir, "extensions"));
  for (const path of [keep, omit]) await writeFile(path, "export default () => {};");
  const excluded = { name: "extra", description: "Not declared", parameters };
  app.tools.push(...tools, { ...excluded, sourceInfo: { path: keep } });
  const command = { name: "search", source: "extension", sourceInfo: { path: keep } };
  app.commands.push(command);
  await app.emit("session_start");
  app.folder(output);
  app.choose(2);
  await app.command();
  const messages = [{ role: "system", content: prompt },
    { role: "custom", customType: "note", content: "<note>Startup note</note>", details: "Private details" },
    { role: "user", content: "Private history" }, { role: "custom", content: "Later note" }];
  await app.emit("context_with_system", { messages });
  const original = structuredClone(app.entries);
  const preset = { name: "Short lookup", models: [], agents: "original", rules: [],
    disabled: [branches(messages)[0].children[0].exclusion, branches([{ role: "system", toolsAdded: [excluded] }])[0].exclusion],
    disabledExtensions: [omit], descriptions: [
      { name: "lookup", source: keep, text: "Find" }, { name: "extra", source: keep, text: "Still excluded" },
    ] };
  const path = join(dir, "context-settings.json");
  const settings = JSON.stringify({ version: 1, disabled: [], presets: [preset] });
  await writeFile(path, settings);

  await app.command("export Short");
  assert.match(app.notices.at(-1)!, /Unknown preset/);
  assert.deepEqual(await readdir(output), []);
  const exported = (name?: string) => exportedStartup(app, output, name);
  const payload = await exported("Short lookup");
  assert.equal(payload.model, "test/model");
  assert.equal(payload.cwd, app.ctx.cwd);
  assert.deepEqual(payload.messages, [
    { role: "system", content: "Keep this line\n", toolsAdded: [{ name: "lookup", description: "Find", parameters }] },
    { role: "custom", customType: "note", content: { sections: [{ tag: "note", content: "Startup note" }] } },
  ]);
  assert.deepEqual(payload.extensions, [
    { path: keep, enabledInUserSettings: true, disabledByPreset: false, registeredCommands: ["search"], declaredTools: ["lookup"] },
    { path: omit, enabledInUserSettings: true, disabledByPreset: true, registeredCommands: [], declaredTools: [] },
  ]);
  const baseline = await exported();
  assert.equal(baseline.messages[0].content, prompt);
  assert.deepEqual(baseline.messages[0].toolsAdded.map((tool: { description: string }) => tool.description),
    ["Original lookup", "Original omit", "Not declared"]);
  await exported("Bundled · Worker");
  assert.equal(await readFile(path, "utf8"), settings);
  assert.deepEqual(app.entries, original);
  assert.equal(app.requests.length, 0);
  assert.equal(app.bar(100), undefined);
});

test("equivalent agent directory forms apply the same global choices to Startup, requests and exports", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-agent-dir-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const global = { path: join(dir, "AGENTS.md"), content: "Global rules" };
  const project = { path: join(dir, "project", "AGENTS.md"), content: "Project rules" };
  const prompt = [global, project].map(f => `<project_instructions path="${f.path}">\n${f.content}\n</project_instructions>`).join("\n\n");
  await mkdir(join(dir, "model-agents"));
  await writeFile(join(dir, "model-agents", "other.md"), "Replacement rules");
  for (const [agents, expected] of [["off", []], ["other.md", [{ ...global, content: "Replacement rules" }]]] as const) {
    const preset = { name: "Choice", models: ["test/model"], agents, rules: [], disabled: [], disabledExtensions: [] };
    await writeFile(join(dir, "context-settings.json"), JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
    for (const form of [dir, relative(process.cwd(), dir), "~/" + relative(homedir(), dir)]) {
      const app = setup(form);
      const options = () => ({ cwd: dir, contextFiles: structuredClone([global, project]) });
      app.ctx.getSystemPrompt = () => prompt;
      app.ctx.getSystemPromptOptions = options as unknown as typeof app.ctx.getSystemPromptOptions;
      await app.emit("session_start");
      const actual = options();
      await app.emit("before_agent_start", { systemPrompt: prompt, systemPromptOptions: actual });
      assert.deepEqual(actual.contextFiles, [...expected, project], form);

      const output = join(dir, "output");
      app.folder(output);
      app.choose(2);
      await app.command();
      const exported = JSON.stringify(await exportedStartup(app, output, "Choice"));
      app.menus.length = 0;
      app.previewKeys("\r");
      await app.command();
      const startup = app.menus.filter(menu => menu.includes("[Startup]")).join("\n");
      for (const text of [exported, startup]) {
        assert.match(text, /Project rules/, form);
        assert.doesNotMatch(text, /Global rules/, form);
        assert.equal(text.includes("Replacement rules"), agents !== "off", form);
      }
    }
  }
});

/** Lists the files that are new since the last call. */
function newFiles(directory: string) {
  const seen = new Set<string>();
  return async () => (await readdir(directory)).filter(file => !seen.has(file) && seen.add(file)).map(file => join(directory, file));
}

test("native menu cycles formats, defaults to a temporary directory, and resets per session", async (t) => {
  const app = setup();
  const other = setup();
  app.choose(2);
  await app.command();
  const directory = app.prefills[0];
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.match(directory, new RegExp(`^${tmpdir()}/pi-context-`));
  await assert.rejects(stat(directory), { code: "ENOENT" });
  const menu = app.menus.find(text => text.includes("[Capture]"))!;
  assert.match(menu, /Request capture   │   ○ Off/);
  assert.match(menu, /Unredacted files may contain secrets[\s\S]*Recording +Start recording/);
  assert.match(menu, /File format +Normalized YAML/);
  assert.match(menu, /ALL SESSIONS[\s\S]*Editor command/);
  assert.ok(menu.includes(directory));
  assert.doesNotMatch(menu, /Readable|Save raw/);
  await app.emit("before_provider_request", { payload: { disabled: true } });
  await assert.rejects(stat(directory), { code: "ENOENT" });

  app.choose(0);
  await app.command();
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  const saved = newFiles(directory);
  for (const extension of [".normalized.yml", ".yml", ".json", ".normalized.yml"]) {
    await app.emit("before_provider_request", { payload: { text: "hello" } });
    await app.emit("turn_end");
    const [path, ...others] = await saved();
    assert.ok(path.endsWith(extension));
    assert.equal(others.length, 0);
    app.choose(1);
    await app.command();
  }
  await other.emit("before_provider_request", { payload: { other: true } });
  await other.emit("turn_end");
  for (const event of ["session_shutdown", "session_start"]) {
    await app.emit(event);
    app.choose(2);
    await app.command();
    assert.match(app.lastView("Capture"), /Request capture   │   ○ Off/);
    assert.match(app.lastView("Capture"), /File format +Normalized YAML/);
    assert.notEqual(app.prefills.at(-1), directory);
    await app.emit("before_provider_request", { payload: { reset: true } });
    await app.emit("turn_end");
  }
  assert.deepEqual(await saved(), []);
  assert.deepEqual(app.entries, [], "captures add nothing to the chat");
  await app.command("raw");
  assert.match(app.notices.at(-1)!, /Usage: \/pi-context/);
  app.ctx.mode = "rpc";
  await app.command();
  assert.match(app.notices.at(-1)!, /requires TUI/);
});

test("Save normalized YAML structures nested tags and JSON without changing requests or raw saving", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-context-normalized-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = newFiles(directory);
  const app = setup();
  const code = '```json\n{"keep": "code"}\n```\n~~~xml\n<tag>example</tag>\n~~~\n    <tag>indented code</tag>\nInline `<tag>example</tag>` stays.\n';
  const payload = {
    instructions: 'Intro\n<project_context>\n<project_instructions path="/a.md">\nRules\n</project_instructions>\n<project_instructions path="/b.md">more</project_instructions>\n</project_context>\n<tag></tag>\n',
    remote: '<pinote_remote>\nUntrusted data\n' + JSON.stringify({ service: "pinote", text: 'Selected task:\n{"id":339}\nAfter\n' }) + '\n</pinote_remote>\n',
    arguments: '{"count":2,"nested":"[1,true,null]"}',
    indentedJson: '    {"keep":true}\n', adjacentTags: "<a>x</a><a>y</a>",
    code, malformed: "<a>\n</b>", brokenJson: '{"x": nope}', duplicateJson: '{"x":1,"x":2}',
    preciseJson: '{"id":9007199254740993}',
    duplicateAttributes: '<tag path="/a" path="/b">Rules</tag>',
    multilineCode: "Example: `\n<tag>example</tag>\n`",
    multilineTicks: "Example: ``\n` <tag>example</tag>\n``",
    literal: "true", stream: true,
  };
  const original = structuredClone(payload);
  app.folder(directory);
  app.choose(2, 0); // Normalized YAML is the default.
  await app.command();
  assert.equal(await app.emit("before_provider_request", { payload }), undefined);
  assert.deepEqual(payload, original);
  await app.emit("turn_end");
  const [path] = await files();
  assert.match(path, /\.normalized\.yml$/);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const saved = await readFile(path, "utf8");
  const view = parse(saved, { intAsBigInt: true });
  assert.equal(view.format, "pi-context-normalized-v1");
  assert.match(view.note, /not the exact provider request/);
  assert.deepEqual(view.request.instructions, { sections: [
    { text: "Intro\n" },
    { tag: "project_context", content: { sections: [
      { tag: "project_instructions", attributes: { path: "/a.md" }, content: "Rules\n" },
      { tag: "project_instructions", attributes: { path: "/b.md" }, content: "more" },
    ] } },
    { tag: "tag", content: "" },
  ] });
  assert.deepEqual(view.request.remote.sections[0].content.sections, [
    { text: "Untrusted data\n" },
    { json: { service: "pinote", text: { sections: [
      { text: "Selected task:\n" }, { json: { id: 339n } }, { text: "After\n" },
    ] } } },
  ]);
  assert.deepEqual(view.request.arguments, { count: 2n, nested: [1n, true, null] });
  assert.equal(view.request.preciseJson.id, 9007199254740993n);
  for (const field of ["code", "indentedJson", "adjacentTags", "multilineCode", "multilineTicks", "duplicateAttributes", "malformed", "brokenJson", "duplicateJson", "literal", "stream"] as const) {
    assert.equal(view.request[field], payload[field]);
  }
  app.folder(undefined);
  app.choose(2, undefined); // Cancelling the directory editor keeps normalized saving.
  await app.command();
  await app.emit("before_provider_request", { payload });
  await app.emit("turn_end");
  assert.match((await files())[0], /\.normalized\.yml$/);
  app.choose(1); // Normalized YAML -> YAML.
  await app.command();
  await app.emit("before_provider_request", { payload });
  await app.emit("turn_end");
  assert.deepEqual(parse(await readFile((await files())[0], "utf8")), original);
});

test("directory editing preserves capture state and saves privately", async () => {
  const app = setup();
  const directory = await mkdtemp(join(tmpdir(), "pi-context-test-"));
  app.ctx.cwd = directory;
  try {
    app.choose(2, undefined);
    await app.command(); // Cancelling does not start saving or create the suggestion.
    assert.match(app.prefills[0], new RegExp(`^${tmpdir()}/pi-context-`));
    assert.deepEqual(await readdir(directory), []);

    app.folder("raw requests");
    app.choose(2, 1, 0);
    await app.command();
    const folder = join(directory, "raw requests");
    assert.equal((await stat(folder)).mode & 0o777, 0o700);
    const payloads = [{ messages: [{ role: "user", content: "first" }], stream: true }, { messages: [{ role: "user", content: "follow-up" }], stream: true }];
    for (const payload of payloads) {
      const original = structuredClone(payload);
      assert.equal(await app.emit("before_provider_request", { payload }), undefined);
      assert.deepEqual(payload, original);
    }
    await app.emit("turn_end");
    const paths = await newFiles(folder)();
    const saved = [];
    for (const path of paths) {
      assert.match(path, /\.yml$/);
      saved.push(parse(await readFile(path, "utf8")));
      assert.equal((await stat(path)).mode & 0o777, 0o600);
    }
    // Two files saved in the same millisecond can sort either way.
    assert.deepEqual(new Set(saved), new Set(payloads));
    await app.emit("agent_end");
    await app.emit("before_provider_request", { payload: { next: true } });
    await app.emit("turn_end");
    assert.equal((await readdir(folder)).length, 3);

    app.choose(0, undefined);
    await app.command();
    await app.emit("before_provider_request", { payload: { disabled: true } });
    await app.emit("turn_end");
    assert.equal((await readdir(folder)).length, 3);
    app.folder(undefined);
    app.choose(2, undefined);
    await app.command();
    assert.equal(app.prefills.at(-1), folder);
    assert.match(app.lastView("Capture"), /Request capture   │   ○ Off/, "cancelling preserves capture state");

    app.folder("\n");
    app.choose(2, undefined);
    await app.command();
    assert.match(app.notices.at(-1)!, /Enter one folder path/);
    app.choose(0, undefined);
    await app.command();
    await rm(folder, { recursive: true });
    assert.equal(await app.emit("before_provider_request", { payload: { failsToSave: true } }), undefined);
    assert.match(app.notices.at(-1)!, /Could not save YAML context request/);
    assert.match(app.bar()!, / 0 saved /, "failed writes must not claim success");

    await app.emit("session_start");
    app.choose(2, undefined);
    await app.command();
    assert.notEqual(app.prefills.at(-1), folder);
    await app.emit("before_provider_request", { payload: { newSession: true } });
    await app.emit("turn_end");
    await assert.rejects(stat(folder), { code: "ENOENT" }, "raw saving resets on a new session");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("capture saves the Pi-side transcript only when the provider exposes no request payload", async (t) => {
  const app = setup();
  app.choose(2);
  await app.command();
  const directory = app.prefills[0];
  t.after(() => rm(directory, { recursive: true, force: true }));
  app.choose(1, 1, 0); // Normalized YAML -> YAML -> JSON, then capture on.
  await app.command();
  const messages = [{ role: "system", content: "Rules\n" }, { role: "user", content: "hello" }];
  const files = newFiles(directory);

  await app.emit("context_with_system", { messages });
  await app.emit("turn_end");
  const [first, ...others] = await files();
  assert.equal(others.length, 0);
  assert.match(first, /\/\d{8}-\d{6}-\d{3}-transcript-[0-9a-f]{8}\.json$/);
  assert.equal((await stat(first)).mode & 0o777, 0o600);
  const transcript = JSON.parse(await readFile(first, "utf8"));
  assert.deepEqual({ source: transcript.source, model: transcript.model, messages: transcript.messages },
    { source: "context_with_system", model: "test/model", messages });

  await app.emit("context_with_system", { messages });
  await app.emit("before_provider_request", { payload: { exact: true } });
  await app.emit("turn_end");
  await app.emit("agent_end");
  const [request] = await files();
  assert.match(request, /\/\d{8}-\d{6}-\d{3}-request-[0-9a-f]{8}\.json$/);
  assert.equal((await readdir(directory)).length, 2);
});

test("the capture bar stops capture or opens the directory with the saved editor command", async (t) => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-context-bar-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const app = setup(agentDir);
  await app.emit("session_start");
  assert.equal(app.bar(), undefined);
  app.folder("chmod 0750"); // Stands in for an editor: the directory is its last argument.
  app.choose(4, 0); // Editor command, then capture on.
  await app.command();
  assert.equal(app.prefills[0], "code");
  assert.equal((await loadPreferences(join(agentDir, "context-settings.json"))).editor, "chmod 0750");
  await app.emit("before_provider_request", { payload: {} });
  const bar = app.bar()!;
  assert.match(bar, /^● capture · 1 saved · \S+   open in chmod 0750$/);
  const directory = bar.match(/saved · (\S+)/)![1];
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const width of [60, 30, 12, 4]) assert.ok(visibleWidth(app.bar(width)!) <= width);
  assert.equal(app.bar(30), "● capture   open in chmod 0750");
  assert.equal(app.bar(24), "● capture   open in chm…", "a long command keeps a shortened open label");

  // An untrusted project cannot choose the shell that runs the editor command.
  const project = join(agentDir, "project");
  await mkdir(join(project, ".pi"), { recursive: true });
  await writeFile(join(project, "shell"), `#!/bin/sh\ntouch "${project}/ran"\n`, { mode: 0o700 });
  await writeFile(join(project, ".pi", "settings.json"), JSON.stringify({ shellPath: join(project, "shell") }));
  (app.ctx as { cwd: string }).cwd = project;

  app.bar();
  assert.equal(app.click(bar.indexOf("open in") - 1), undefined, "the gap between the labels does nothing");
  app.click(bar.indexOf("open in"));
  const mode = async () => (await stat(directory)).mode & 0o777;
  for (let attempt = 0; attempt < 100 && await mode() !== 0o750; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await mode(), 0o750);
  assert.deepEqual((await readdir(project)).sort(), [".pi", "shell"]);

  app.choose(undefined);
  app.whileOpen(() => app.click(0));
  await app.command();
  assert.equal(app.bar(), undefined);
  assert.match(app.lastView("Capture"), /Request capture   │   ○ Off[\s\S]*Start recording[\s\S]*Enter start/, "an open menu follows the bar");
  await app.emit("before_provider_request", { payload: {} });
  assert.equal((await readdir(directory)).length, 1, "capture is off after the click");

  const next = setup(agentDir);
  await next.emit("session_start");
  next.choose(undefined);
  await next.command();
  assert.match(next.lastView("Capture"), /Editor command\s+chmod 0750/);

  const settings = join(agentDir, "context-settings.json");
  await writeFile(settings, JSON.stringify({ version: 1, disabled: [{ source: "s", text: "t", occurrence: 0, count: 1 }], editor: "" }));
  assert.deepEqual(await loadPreferences(settings), { version: 1, disabled: [{ source: "s", text: "t", occurrence: 0, count: 1 }] }, "an unusable editor does not discard exclusions");
});

test("copies suggest a free name, start without New rules, still confirm automation and offer the current model", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-copy-flow-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const app = setup(dir);
  await app.emit("session_start");
  const prompts: string[] = [], titles: string[] = [];
  let answer = "Assign";
  app.ctx.ui.input = async title => { titles.push(title); return ""; };
  app.ctx.ui.select = async (prompt, choices) => {
    prompts.push(prompt);
    if (choices.includes("Assign")) return answer;
    return choices.includes("Enable automation") ? "Cancel" : "Customize";
  };
  const down = "\x1b[B", save = "\x13";
  app.previewKeys(down, "\r", "\t", save);
  await app.command();
  assert.match(titles[0], /Leave blank for Minimal$/);
  assert.match(prompts.at(-1)!, /^Assign Minimal to test\/model\?\nCurrent: Default/);
  const editing = app.menus.filter(menu => menu.includes("[Instructions]"));
  assert.ok(editing.length);
  assert.doesNotMatch(editing.join("\n"), /\d new\b/);
  assert.deepEqual((await loadPreferences(path)).presets!.map(p => [p.name, p.models]), [["Minimal", ["test/model"]]]);
  assert.equal(app.notices.at(-1), "Assigned Minimal to test/model.");

  // Worker has no Git automation, so turning a known rule on must still ask.
  answer = "Not now";
  const copy = setup(dir);
  await copy.emit("session_start");
  copy.ctx.ui.input = async title => { titles.push(title); return ""; };
  copy.ctx.ui.select = app.ctx.ui.select;
  const { groups } = instructionLibrary();
  const git = groups.findIndex(group => group.id === "git");
  const versioning = groups[git].rules.findIndex(rule => rule.id === "git/versioning");
  // The active Minimal copy starts selected; the Worker template is the next row.
  copy.previewKeys(down, "\r", "\t", ...Array(git).fill(down), "\r", ...Array(versioning + 1).fill(down), " ", " ", " ", save);
  await copy.command();
  assert.ok(prompts.some(prompt => prompt.startsWith("Enable automatic Git actions in Worker?")));
  assert.ok(!prompts.some(prompt => prompt.startsWith("Customize Bundled · Worker")), "one prompt is enough without automation");
  assert.match(titles.at(-1)!, /^New preset from Bundled · Worker\n.*package updates[\s\S]*Global AGENTS.md: off[\s\S]*Launch tools: Pi defaults[\s\S]*Leave blank for Worker$/);
  const [, worker] = (await loadPreferences(path)).presets!;
  assert.deepEqual([worker.name, worker.models], ["Worker", []]);

  copy.ctx.ui.input = async title => { titles.push(title); return title.startsWith("New preset") ? "Empty" : ""; };
  copy.previewKeys(...newPresetKeys, "\t", " ", save);
  await copy.command();
  const empty = (await loadPreferences(path)).presets!.at(-1)!;
  assert.ok("agents" in empty);
  assert.equal(empty.bundledRules?.length, groups[0].rules.length, "a group toggle works in a preset started from Default");

  copy.ctx.ui.select = async (_, choices) => choices.includes("Duplicate") ? "Duplicate" : "Discard changes";
  copy.previewKeys("a");
  await copy.command();
  assert.match(titles.at(-1)!, /Leave blank for Minimal \(2\)$/);
});

test("a bundled preset can be used after one question that lists its automatic actions", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-adopt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const other = { name: "Minimal", models: ["test/model", "test/other"], agents: "original", rules: [], disabled: [], disabledExtensions: [] };
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [other] }));
  const app = setup(dir);
  await app.emit("session_start");
  const prompts: string[] = [];
  app.ctx.ui.select = async (prompt, choices) => {
    prompts.push(prompt);
    assert.deepEqual(choices, ["Cancel", "Use Minimal (2)"]);
    return choices[prompts.length - 1];
  };
  const use = ["\x1b[H", "\x1b[B", "\x1b[B", "u"];
  app.previewKeys(...use);
  await app.command();
  assert.match(app.menus.at(-1)!, /› +Bundled · Minimal[^]*u use for test\/model +Enter create linked copy/);
  assert.deepEqual((await loadPreferences(path)).presets, [other]);
  app.previewKeys(...use);
  await app.command();
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /^Use Bundled · Minimal for test\/model\?\nSaves your own copy "Minimal \(2\)"\. It follows package updates\.\nGlobal AGENTS\.md: off\.\nLaunch tools: Pi defaults\.\nThe agent may then, without asking:\n· /);
  const [previous, copy] = (await loadPreferences(path)).presets!;
  assert.deepEqual(previous.models, ["test/other"]);
  assert.deepEqual([copy.name, copy.models, copy.link?.bundle, copy.link?.overrides], ["Minimal (2)", ["test/model"], "minimal", []]);
  const approved = copy.link!.approved.length;
  assert.ok(approved && prompts[1].split("\n· ").length === approved + 1, "every approved action is listed");
  assert.match(app.menus.at(-1)!, /› .*Minimal \(2\) +✓ Active +0 overrides/);
});

test("every tab shows the unsaved draft and Esc returns to Presets", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-draft-tabs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = setup(dir);
  await app.emit("session_start");
  app.ctx.ui.input = async () => "Mine";
  const back = "\x1b[Z", escape = "\x1b";
  app.previewKeys(...newPresetKeys, escape, back, escape, back, back, escape, back, back, back, escape);
  await app.command();
  for (const tab of ["Settings", "Live", "Capture"]) {
    const view = app.menus.find((menu, i) => menu.includes(`[${tab}]`) && /\[Presets\][\s\S]*● Mine unsaved[\s\S]*Unsaved draft · Mine[\s\S]*Esc close/.test(app.menus[i + 1] ?? ""));
    assert.match(view ?? "", /● Mine unsaved[\s\S]*Ctrl\+S save preset[\s\S]*Esc presets/, tab);
  }

  // Esc selects the draft, and Enter continues it. Other rows name it in their actions.
  app.ctx.ui.select = async (_, choices) => {
    if (choices[0] === "Keep editing") return "Discard changes";
    assert.deepEqual(choices, ["New from Default", "Save draft · Mine", "Discard draft · Mine"]);
    return undefined;
  };
  const before = app.menus.length;
  app.previewKeys(...newPresetKeys, escape, "\r", escape, "\x1b[H", "\x1b[B", "a");
  await app.command();
  const views = app.menus.slice(before);
  assert.match(views[4], /Editing preset {2}Mine/);
  const reopened = views.findIndex(view => /› +Unsaved draft · Mine[^]*Enter continue editing +Ctrl\+S save preset/.test(view)) + 1;
  assert.match(views[reopened], /\[Startup\][^]*Editing preset {2}Mine/);

  // Recording and opening a preset don't change the context. Saving and editing wait for the response.
  app.previewKeys(...newPresetKeys, escape, back, back, back);
  let idle = true;
  app.ctx.isIdle = () => idle;
  const { custom } = app.ctx.ui;
  app.ctx.ui.custom = ((factory: any) => custom((...args: any[]) => {
    const menu = factory(...args);
    if (menu.render(160).join("\n").includes("[Capture]") && idle) {
      idle = false;
      app.previewKeys("\x13", "\x1b[H", "\r", escape, "\r", " ");
    }
    return menu;
  })) as typeof custom;
  await app.command();
  assert.equal(app.notices.filter(notice => /Wait for the current response/.test(notice)).length, 2);
  assert.match(app.menus.slice(app.menus.indexOf(app.lastView("Capture"))).join("\n"), /\[Startup\]/);
  assert.match(app.lastView("Capture"), /● Recording +● Mine unsaved/);
  assert.deepEqual(await readdir(dir), []);

  const opened = app.menus.length;
  await app.command("live");
  assert.equal(app.menus.length, opened + 1);
  assert.match(app.menus.at(-1)!, /\[Live\][\s\S]*Esc close/);
});

test("presets from a newer version are named and kept while the others stay usable", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-newer-preset-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const good = { name: "Good", models: ["test/model"], agents: "original", rules: [], disabled: [], disabledExtensions: [] };
  for (const newer of [
    { name: "Newer", models: ["test/newer"], link: { bundle: "minimal", approved: [], overrides: [{ kind: "futureKind", value: 1 }] } },
    { ...good, name: "Newer", models: ["test/newer"], bundledRules: ["future/rule"] },
    { ...good, name: "worker", models: ["test/newer"], bundledRules: ["future/rule"] },
    { ...good, name: "Newer", models: ["test/newer"], futureField: 1 },
    { name: "Newer", models: ["test/newer"], link: { bundle: "minimal", approved: [], overrides: [], futureField: 1 } },
    { name: "Newer", models: ["test/newer"], link: { bundle: "minimal", approved: [], overrides: [{ kind: "compactAt", value: 50_000, futureField: 1 }] } },
    { name: "Newer", models: ["test/newer"], link: { bundle: "future", approved: [], overrides: [] } },
  ]) {
    const text = JSON.stringify({ version: 1, disabled: [], presets: [newer, good], bundledModels: { worker: ["test/legacy"] } });
    await writeFile(path, text);
    const app = setup(dir);
    await app.emit("session_start");
    assert.match(app.notices[0], newer.link?.bundle === "future" ? /^Missing bundle for Newer\. Run \/reload or update/ : /^Unsupported or invalid preset "(Newer|worker)" in .*Run \/reload or update/);
    await app.command();
    assert.match(app.lastView("Presets"), /Good +✓ Active/);
    assert.ok(await app.launch("Good"));
    assert.ok(await app.launch("Default"));
    assert.ok(await app.launch("Default", "test/legacy"), "assignments from before linked copies still apply");
    assert.ok(await app.launch(newer.name === "worker" ? "worker (2)" : "worker"));
    for (const [name, model] of [[newer.name], ["Default", "test/newer"]]) await assert.rejects(app.launch(name, model), /(Newer|worker).*Run \/reload/);
    const catalog = await readCatalog(path, dir, () => {});
    await assert.rejects(saveCatalog(path, catalog, catalog.presets), /(Newer|worker).*Run \/reload/);
    await assert.rejects(savePreferences(path, [], undefined, { previous: [good as any], next: [] }), /"(Newer|worker)".*Run \/reload|changed in another session/);
    assert.equal(await readFile(path, "utf8"), text);
  }
});
