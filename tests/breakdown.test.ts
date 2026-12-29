import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { createBashToolDefinition, createEventBus, createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { applyDescriptions } from "../src/descriptions.ts";
import { defaultPreset, type Exclusion } from "../src/preferences.ts";
import { contextSources } from "../src/sources.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { renderBreakdown, startupCosts, type Breakdown } from "../src/breakdown.ts";
import { branches, flatten } from "../src/startup.ts";

const theme = { fg: (_: string, s: string) => `\x1b[35m${s}\x1b[39m`, bold: (s: string) => `\x1b[1m${s}\x1b[22m` };

test("startup costs partition the preset estimate across retained instructions, messages and grouped tools", () => {
  const prompt = `Base\n<project_context>\n<project_instructions path="/agent/AGENTS.md">\nprivate\n</project_instructions>\n<project_instructions path="/app/AGENTS.md">\n# Remove\nsecret\nextra\n# Keep\nrule\n</project_instructions>\n</project_context>\n<skills>\nSkill\n</skills>`;
  const tools = ["read", "a", "b", "c"].map((name, i) => ({ name, sourceInfo: { path: i ? "/private/demo/index.ts" : "builtin:read" } })) as ToolInfo[];
  const toolsAdded = tools.map(({ name }) => ({ name, description: "secret" }));
  const roots = branches([{ role: "system", content: prompt, toolsAdded }, { role: "custom", content: "private message" },
    { role: "user", content: "later" }, { role: "custom", content: "not startup" }]);
  const disabled = flatten(roots).filter(node => node.raw === "# Remove\nsecret\nextra\n" || node.raw === "secret\n" || node.source === "tool:b");
  assert.equal(disabled.length, 3);
  const costs = startupCosts(roots, tools, disabled.map(node => node.exclusion), "/agent", "model.md");
  assert.equal(costs.instructions, prompt.length - "# Remove\nsecret\nextra\n".length);
  assert.equal(costs.messages, "private message".length);
  assert.equal(costs.declarations, toolsAdded.filter(t => t.name !== "b").reduce((sum, tool) => sum + JSON.stringify(tool).length, 0));
  assert.deepEqual(costs.extensions.map(r => [r.label, r.tools]), [["demo", 2]]);
  assert.deepEqual(costs.prompt.map(r => r.label).sort(), ["Base prompt & rules", "Core tools", "Global model.md", "Project instructions", "Skills", "Startup messages"]);
  assert.equal(costs.prompt.find(r => r.label === "Core tools")?.tools, 1);
  assert.doesNotMatch(JSON.stringify(costs), /secret|private/);
  assert.equal([...costs.prompt, ...costs.extensions].reduce((sum, row) => sum + row.tokens, 0), Math.ceil(costs.chars / 4));
});

test("rule file bullets get their own row in standard and custom prompts without changing the total", () => {
  const rules = "- Base\n- From file\n- Bundled";
  const quoted = '<project_context>\n<project_instructions path="/app/AGENTS.md">\n- From file\n</project_instructions>\n</project_context>';
  for (const section of ["rules", "model_rules"]) {
    const roots = branches([{ role: "system", content: `Base\n<${section}>\n${rules}\n</${section}>\n${quoted}` }]);
    const chars = (fileRules?: string[]) => startupCosts(roots, [], [], "/agent", undefined, undefined, fileRules);
    const costs = chars(["From file"]);
    const row = costs.prompt.find(r => r.label === "Model rules")!;
    assert.ok(row.pinned && Math.abs(row.tokens - "- From file\n".length / 4) < 1);
    assert.equal(costs.chars, chars().chars);
    assert.equal(costs.prompt.reduce((sum, r) => sum + r.tokens, 0), Math.ceil(costs.chars / 4));
    assert.ok(!chars().prompt.some(r => r.label === "Model rules"));
    const off = flatten(roots).find(node => node.source === "section:" + section && node.raw === "- From file\n")!;
    assert.ok(!startupCosts(roots, [], [off.exclusion], "/agent", undefined, undefined, ["From file"]).prompt.some(r => r.label === "Model rules"));
  }
});

test("custom prompt rules and extensions named Model rules are not counted as rule files", () => {
  const roots = branches([{ role: "system", content: "<rules>\n- Same\n</rules>\n\n<model_rules>\n- Same\n</model_rules>" },
    { role: "custom", customType: "demo", content: "Extension message" }]);
  const events = createEventBus();
  events.on("context:sources-v1", data => (data as { reply(value: unknown): void }).reply({
    id: "demo", name: "Model rules", path: "/demo.ts", messages: { demo: "Message" },
  }));
  const sources = contextSources(events);
  const rows = (disabled: Exclusion[] = []) => startupCosts(roots, [], disabled, "/agent", undefined, sources, ["Same"])
    .prompt.filter(row => row.label === "Model rules");
  assert.deepEqual(rows().map(row => !!row.pinned).sort(), [false, true]);
  assert.ok(rows().find(row => row.pinned)!.tokens <= 2);
  const section = flatten(roots).find(node => node.source === "section:model_rules")!;
  assert.deepEqual(rows([section.exclusion]).map(row => !!row.pinned), [false]);
});

test("model rules stay visible beyond the row limit", () => {
  const prompt = [...Array.from({ length: 9 }, (_, n) => ({ label: `row-${n}`, tokens: 100 })), { label: "Model rules", tokens: 5, pinned: true }];
  const text = stripVTControlCharacters(renderBreakdown({ preset: "Test", pending: false, ratio: 4, extensions: [], prompt }, 60, theme).join("\n"));
  assert.match(text, /row-6.*\n +Model rules.* 5\n +\+2 more/);
  assert.doesNotMatch(text, /row-7/);
  assert.match(text, /≈ 905/);
});

test("parameter compaction only changes descriptions on exact stock declarations", () => {
  const defs = [createReadToolDefinition, createBashToolDefinition, createEditToolDefinition, createWriteToolDefinition];
  const tools = defs.map<ToolInfo>(create => {
    const { name, description, parameters } = create("/tmp");
    return { name, description, parameters, exposure: "direct",
      sourceInfo: { path: "builtin:" + name, source: "builtin", scope: "user", origin: "top-level" } };
  });
  const preset = { ...defaultPreset(), compactParameters: true as const };
  const declarations = tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
  const messages = [{ role: "system", toolsAdded: declarations }];
  const before = JSON.stringify(messages);
  const strip = (v: unknown) => JSON.stringify(v, (key, value) => key === "description" ? undefined : value);
  const compact = applyDescriptions(messages, tools, preset);
  assert.equal(JSON.stringify(messages), before);
  assert.equal(strip(compact), strip(messages));
  for (const [i, tool] of compact[0].toolsAdded.entries()) {
    assert.ok(JSON.stringify(tool).length < JSON.stringify(declarations[i]).length);
    assert.equal(tool.description, declarations[i].description);
  }

  const read = declarations[0];
  const changed = { ...read, parameters: { ...read.parameters, additionalProperties: false } };
  const patch = { role: "system", toolsAdded: [changed, { ...read, description: "Dynamic loadout" }] };
  assert.deepEqual(applyDescriptions([patch], tools, preset), [patch]);
  const custom = { ...tools[0], sourceInfo: { ...tools[0].sourceInfo, path: "/custom.ts" } };
  assert.deepEqual(applyDescriptions(messages, [custom], preset), messages);
  assert.deepEqual(applyDescriptions(messages, tools, defaultPreset()), messages);
});

test("startup overrides retain their label at compact widths, including longer core descriptions", () => {
  const tools = [{ name: "read", sourceInfo: { path: "builtin:read" } }] as ToolInfo[];
  const roots = branches([{ role: "system", toolsAdded: [{ name: "read", description: "file" }] }], tool => ({ ...tool, description: "read a file!" }));
  const data = { preset: "Test", pending: false, ...startupCosts(roots, tools, [], "/agent") };
  const render = (width: number) => stripVTControlCharacters(renderBreakdown(data, width, theme).join("\n"));
  assert.match(render(112), /Core tools \(1\) +Override \+2 +\d+/);
  assert.match(render(28), /Core tools \(1\) +Override +\d+/);
  assert.equal(startupCosts(roots, tools, [roots[0].exclusion], "/agent").overridden.size, 0);
});

test("startup table shares a scale, stacks responsively and keeps the total for omitted rows", () => {
  const data: Breakdown = { preset: "試験\x1b\n", pending: false, ratio: 4,
    extensions: Array.from({ length: 10 }, (_, n) => ({ label: `ext-${n}\x1b\n`, tokens: 100, tools: 3 })),
    prompt: [{ label: "Core tools", tokens: 200, tools: 4 }] };
  const render = (width: number) => stripVTControlCharacters(renderBreakdown(data, width, theme).join("\n"));
  const wide = render(96);
  assert.match(wide, /Startup.*試験\\u001b\\u000a.*≈ 1,200 tokens/);
  assert.match(wide, /Extension tools +≈ 1,000 +Prompt context +≈ 200/);
  assert.match(wide, /ext-0\\u001b\\u000a \(3\) +━{6}·{6} +100 +Core tools \(4\) +━{12} +200/);
  assert.match(wide, /\+2 more/);
  assert.doesNotMatch(wide, /ext-8/);
  assert.match(render(80), /Extension tools.*Prompt context/);
  assert.match(render(48), /Extension tools.*\n[^]*\+2 more\n\n +Prompt context/);
  assert.match(render(32), /Startup.*≈ 1,200 tokens/);
  for (const width of Array.from({ length: 161 }, (_, i) => i)) {
    assert.ok(renderBreakdown(data, width, theme).every(line => visibleWidth(line) <= width), `width ${width}`);
  }
  const empty = renderBreakdown({ ...data, extensions: [], prompt: [], pending: true }, 96, theme).join("\n");
  assert.match(empty, /≈ 0 tokens/);
  assert.match(empty, /reload extensions/);
});
