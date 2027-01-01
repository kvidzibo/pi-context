import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createEventBus, SessionManager, type ExtensionAPI, type ExtensionCommandContext, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { modelPanel, currentProfile, modelRules, provisionalPrompt, replacementSource } from "../src/models.ts";
import { extensionsPanel } from "../src/extensions.ts";
import { defaultPreset, type Exclusion } from "../src/preferences.ts";
import { normalize } from "../src/normalize.ts";
import { projectedStartup, startupContext } from "../src/projection.ts";
import { analyse } from "../src/provenance.ts";
import { branches, filterStartup, flatten } from "../src/startup.ts";
import { startupPanel } from "../src/tree.ts";

test("model rules and replacement preview match injection, preserve project instructions and trace the real file", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-context-profiles-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "AGENTS.md");
  const project = { path: join(dir, "project/AGENTS.md"), content: "Stay" };
  const global = { path, content: "Original" };
  const override = join(dir, "model-agents", "demo__gpt.md");
  await mkdir(join(dir, "model-rules"));
  await mkdir(join(dir, "model-agents"));
  await writeFile(path, global.content);
  await writeFile(override, "# Project\n- New rule\n");
  await writeFile(join(dir, "model-rules", "gpt*.md"), "- First\n- Second");
  let start!: (event: any, ctx: any) => Promise<void>;
  const pi = {
    on: (_: string, fn: typeof start) => { start = fn; },
  } as unknown as ExtensionAPI;
  const preset = { name: "Automatic", rules: "auto" as const, agents: "auto", disabled: [], disabledExtensions: [], models: ["demo/gpt"] };
  modelRules(pi, dir, () => preset);
  const options = { contextFiles: [global, project], sections: {}, promptGuidelines: ["First"] };
  const prompt = '<tools>\n</tools>\n\n<rules>\n- First\n- Be concise in your responses\n- Show file paths clearly when working with files\n</rules>\n\n<docs>\n</docs>\n' +
    options.contextFiles.map(file => `<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>`).join("\n");
  const ctx = { model: { provider: "demo", id: "gpt" }, getSystemPrompt: () => prompt,
    sessionManager: SessionManager.inMemory(dir), ui: { setStatus() {} },
    getSystemPromptOptions: () => options } as unknown as ExtensionCommandContext;
  const p = await currentProfile(ctx, dir, preset);
  const preview = provisionalPrompt(ctx, dir, p);
  assert.match(preview, /<rules>\n- First\n- Second\n- Be concise/);
  assert.match(preview, /# Project\n- New rule/);
  assert.doesNotMatch(preview, /Original/);
  const roots = branches([{ role: "system", content: preview }]);
  const source = replacementSource(dir, p, roots);
  const node = flatten(roots).find(node => node.raw === "- New rule\n")!;
  const report = await analyse([node.exclusion], { ...options, cwd: dir }, [], source);
  assert.equal((report[0].origins[0] as { path: string }).path, override);
  assert.equal(replacementSource(dir, p, branches([{ role: "system", content: prompt }])), undefined);
  // An unterminated fence in a later file leaves one unsplit prompt, still holding the replacement.
  const unsplit = branches([{ role: "system", content: preview.replace("\nStay\n", "\n```\nStay\n") }]);
  assert.equal(flatten(unsplit).length, 1);
  const whole = await analyse([unsplit[0].exclusion], { ...options, cwd: dir }, [], replacementSource(dir, p, unsplit));
  assert.deepEqual(whole[0].origins.map(origin => "path" in origin && origin.path), [override]);
  const quoted = `Example\n~~~xml\n<project_instructions path="${path}">\n${await readFile(override, "utf8")}\n</project_instructions>\n~~~\n\n${prompt}`;
  assert.equal(replacementSource(dir, p, branches([{ role: "system", content: quoted }])), undefined);
  const run = structuredClone(options);
  await start({ systemPromptOptions: run }, ctx);
  assert.equal(run.contextFiles[0].content, await readFile(override, "utf8"));
  assert.deepEqual(run.contextFiles[1], project);
  assert.equal(global.content, "Original");
  assert.equal(await readFile(path, "utf8"), "Original");
  assert.ok(run.promptGuidelines.includes("Second"));
  assert.equal((await modelPanel(ctx, dir, preset)).items.find(row => row.id === "file:gpt*.md")?.value, "on");
  const custom = { ...structuredClone(options), customPrompt: "custom" };
  await start({ systemPromptOptions: custom }, ctx);
  assert.deepEqual(custom.sections, { model_rules: "- First\n- Second" });

  // Pi renders a custom preamble without its default tools/rules sections,
  // then adds cwd and the custom sections. Lifecycle events see just this text.
  const customBase = "custom\n\n<cwd>\n/project\n</cwd>";
  const event = { model: ctx.model, getSystemPrompt: () => customBase } as typeof ctx;
  const command = { ...event, getSystemPromptOptions: () => ({ ...custom, cwd: dir }) };
  const expected = customBase + "\n\n<model_rules>\n- First\n- Second\n</model_rules>";
  assert.equal(provisionalPrompt(event, dir, p), expected);
  assert.equal(provisionalPrompt(command, dir, p), expected);
  const forced = { ...command, getSystemPromptOptions: () => ({ cwd: dir, forceSystemPrompt: "opaque" }) };
  assert.equal(provisionalPrompt(forced, dir, p), "opaque");
  assert.equal(provisionalPrompt({ ...event, getSystemPrompt: () => "opaque" }, dir, p), "opaque");
});

test("Startup exclusions agree with normalized export and Pi section messages across Markdown boundaries", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-context-sections-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const events = createEventBus();
  const pi = { events, getActiveTools: () => [], getAllTools: () => [], getCommands: () => [] };
  const content = "# Advice\n## Nested\nTry <placeholder>\nKeep";
  const hint = "<hint>\n" + content + "\n</hint>";
  events.on("system-prompt:preview-v1", data => (data as { reply(value: unknown): void }).reply({
    path: "/demo.ts", section: "hint", content,
  }));
  const cwd = "<cwd>\n/project\n</cwd>";
  const user = { role: "user", content: hint };
  for (const preamble of ["Keep\n# Style\nBe brief", "Keep\n```\n<example>"]) {
    const project_context = '<project_context>\n<project_instructions path="/test.md">\n~~~\n<example>\n</project_instructions>\n</project_context>';
    const earlier = "<earlier>\nPrior hook\n</earlier>";
    const base = [preamble, project_context, cwd, earlier].join("\n\n");
    const ctx = { cwd: dir, getSystemPrompt: () => base, getSystemPromptOptions: () => ({ cwd: "/project", customPrompt: preamble }),
      sessionManager: { getBranch: () => [] } } as unknown as ExtensionCommandContext;
    const preset = defaultPreset();
    const profile = await currentProfile(ctx, dir);
    const projected = projectedStartup(pi, ctx, dir, profile, preset, {});
    const roots = branches(projected.messages, undefined, projected.preview);
    // Startup breakdown and footer lifecycle events lack getSystemPromptOptions.
    const lifecycle = projectedStartup(pi, { ...ctx, getSystemPromptOptions: undefined }, dir, profile, preset, {});
    assert.deepEqual(branches(lifecycle.messages, undefined, lifecycle.preview), roots);
    const panel = () => startupPanel(roots, [], preset.disabled, new Set(), () => {}, false);
    const system = { role: "system", content: "", sections: { preamble, project_context, cwd, earlier, hint } };
    const cases = [
      ...(preamble.includes("# Style") ? [["# Style\nBe brief", "preamble"], ["Be brief", "preamble"]] : []),
      [earlier, "earlier"], ["Prior hook\n", "earlier"],
      ["Try <placeholder>\n", "hint"], ["## Nested\nTry <placeholder>\nKeep\n", "hint"], [hint, "hint"],
    ];
    for (const [raw, key] of cases) {
      const node = flatten(roots).find(node => node.raw === raw)!;
      assert.ok(node, raw);
      preset.disabled = [node.exclusion];
      assert.equal(panel().startupChars, roots[0].raw.length - raw.length);
      const expected: Record<string, string> = { ...system.sections };
      expected[key] = expected[key].replace(raw, "");
      const request = filterStartup([system, user, system], preset.disabled);
      assert.deepEqual(request, [{ ...system, sections: expected }, user, { ...system, sections: expected }]);
      const exported = await startupContext(pi, ctx, dir, preset);
      assert.deepEqual(normalize(exported.messages[0].content), normalize(Object.values(expected).filter(Boolean).join("\n\n")));
      if (key === "hint") {
        const changed = { ...system, sections: { ...system.sections, hint: hint.replace("<placeholder>", "/real") } };
        assert.deepEqual(filterStartup([changed], preset.disabled), [changed]);
        const opaque = { role: "system", content: roots[0].raw };
        assert.deepEqual(filterStartup([opaque], preset.disabled), [opaque]);
      }
    }
  }
});

test("a saved project instruction stays selectable and excluded when its last sibling disappears", () => {
  const line = "Run tests.\n";
  const user = { role: "user", content: line };
  for (const heading of ["", "# Rules\n"]) {
    const system = (body: string, path = "/AGENTS.md") => ({
      role: "system", content: "", sections: {
        project_context: `<project_context>\n<project_instructions path="${path}">\n${heading}${body}</project_instructions>\n</project_context>`,
      },
    });
    const disabled: Exclusion[] = [];
    const preview = (body: string) => {
      const roots = branches([{ role: "system", content: system(body).sections.project_context }]);
      const panel = startupPanel(roots, [], disabled, new Set(), () => {}, false);
      const file = panel.items[0].children![0].children![0];
      const parent = heading ? file.children![0] : file;
      return { file, leaf: parent.children![0] };
    };
    preview(line + "Old sibling.\n").leaf.space!();
    for (const siblings of ["", "New sibling.\n", "New sibling.\nAnother.\n"]) {
      const { leaf } = preview(line + siblings);
      assert.equal(leaf?.raw, line);
      assert.equal(leaf.state, "off");
      assert.ok(leaf.space);
      const messages = [system(line + siblings), user, system(line + siblings)];
      assert.deepEqual(filterStartup(messages, disabled), [system(siblings), user, system(siblings)]);
      assert.deepEqual(messages, [system(line + siblings), user, system(line + siblings)]);
    }
    const changed = [system("Run more tests.\n"), user, system(line + line), system(line, "/other.md")];
    assert.deepEqual(filterStartup(changed, disabled), changed);

    preview(line).file.space!();
    assert.equal(filterStartup([system(line)], disabled)[0].sections.project_context, "<project_context>\n\n</project_context>");
    preview(line).file.space!();
    assert.equal(preview(line).leaf.state, "off");
  }
});

test("tool totals count children once, group exclusions are exact and do not disable the extension", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-context-extensions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "extensions"));
  const path = join(dir, "extensions", "tools.ts");
  const self = join(dir, "extensions", "context.ts");
  for (const file of [path, self]) await writeFile(file, "export default () => {};");
  const toolsAdded = ["first", "second"].map(name => ({ name, description: "example", parameters: {} }));
  const tools = toolsAdded.map(tool => ({ ...tool, sourceInfo: { path } })) as unknown as ToolInfo[];
  const pi = {
    getActiveTools: () => ["first", "second"],
    getAllTools: () => tools,
    getCommands: () => [{ name: "pi-context", source: "extension", sourceInfo: { path: self } }],
  } as unknown as ExtensionAPI;
  const messages = [{ role: "system", content: "", toolsAdded }];
  const disabled: Exclusion[] = [];
  const panel = () => startupPanel(branches(messages), tools, disabled, new Set(), () => {}, true);
  const chars = toolsAdded.reduce((n, tool) => n + JSON.stringify(tool).length, 0);
  assert.equal(panel().items.length, 1);
  assert.equal(panel().items[0].chars, chars);
  await panel().items[0].children![1].space!();
  assert.equal(panel().items[0].state, "mixed");
  assert.equal(panel().items[0].chars, JSON.stringify(toolsAdded[0]).length);
  await panel().items[0].space!();
  assert.equal(panel().items[0].chars, 0);
  assert.deepEqual(filterStartup(messages, disabled)[0].toolsAdded, []);
  const changed = [{ ...messages[0], toolsAdded: [{ ...toolsAdded[0], description: "changed" }] }];
  assert.deepEqual(filterStartup(changed, disabled), changed);
  await panel().items[0].space!();
  assert.deepEqual(disabled, []);
  let confirm = false;
  const ctx = { cwd: dir, ui: { select: async (title: string, choices: string[]) => {
    assert.match(title, /Global Pi setting.*\/reload/);
    assert.deepEqual(choices, ["Cancel", "Disable globally"]);
    return choices[confirm ? 1 : 0];
  }, notify() {} } } as unknown as ExtensionCommandContext;
  const extensions = () => extensionsPanel(pi, ctx, dir, new Set());
  const first = await extensions();
  assert.deepEqual(first.items.map(row => row.label), ["tools"]);
  assert.equal(first.items[0].children?.length, 2);
  assert.equal(first.items[0].chars, chars);
  assert.equal(first.items[0].children?.[0].value, "Declared");
  tools[1].exposure = "hidden";
  const hidden = (await extensions()).items[0];
  assert.equal(hidden.children?.[1].value, "not declared");
  assert.equal(hidden.children?.[1].chars, undefined);
  assert.equal(hidden.chars, first.items[0].children?.[0].chars);
  await first.items[0].space!();
  assert.match((await extensions()).items[0].value!, /on$/);
  confirm = true;
  await first.items[0].space!();
  assert.match((await extensions()).items[0].value!, /off$/);
  assert.deepEqual(disabled, []);
});

test("shared folder edits from two open panels both survive, and a conflict is reported", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-context-folders-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let input = "", field: string | undefined;
  const ctx = { getSystemPromptOptions: () => ({}), getSystemPrompt: () => "", ui: { editor: async (_title: string, value: string) => { field = value; return input; } } } as unknown as ExtensionCommandContext;
  const open = async () => {
    const { items } = await modelPanel(ctx, dir);
    return (id: string, path: string) => { input = path; return items.find(item => item.id === id)!.enter!(); };
  };
  const saved = async () => JSON.parse(await readFile(join(dir, "pi-model-rules.json"), "utf8"));
  let [a, b] = [await open(), await open()];
  await a("rulesDir", "/a1");
  await b("agentsDir", "/b1");
  assert.deepEqual(await saved(), { rulesDir: "/a1", agentsDir: "/b1" });
  [a, b] = [await open(), await open()];
  await a("rulesDir", "");
  await b("agentsDir", "/b2");
  assert.equal(field, "/b1");
  assert.deepEqual(await saved(), { agentsDir: "/b2" });
  await assert.rejects(async () => a("agentsDir", "/a2"), /changed in another session/);
  assert.deepEqual(await saved(), { agentsDir: "/b2" });
});
