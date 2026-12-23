import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { preview, type Navigation } from "../src/preview.ts";
import { modelPanel } from "../src/models.ts";
import { defaultPreset } from "../src/preferences.ts";
import { startupPanel } from "../src/tree.ts";
import { branches, flatten } from "../src/startup.ts";

initTheme("dark");
const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s };

test("extensions separate token estimates from declaration and enablement states", async () => {
  const nav: Navigation = { tab: "Extensions", selected: {}, split: false };
  let menu!: Component;
  const ctx = { ui: { custom: async (factory: any) => {
    menu = factory({ terminal: { columns: 96, rows: 30 }, requestRender() {} }, theme, getKeybindings(), () => {});
  } } } as unknown as ExtensionCommandContext;
  await preview(ctx, nav, {
    title: "Extensions", summary: "1 source", items: [{
      id: "extension", label: "Example", value: "on", chars: 600, source: "fixture", raw: "two tools",
      children: [
        { id: "one", label: "first", value: "Declared", chars: 400, raw: "one", source: "fixture" },
        { id: "two", label: "second", value: "Declared", chars: 200, raw: "two", source: "fixture" },
      ],
    }],
  });
  menu.handleInput!("\r");
  const render = (width: number) => stripVTControlCharacters(menu.render(width).join("\n"));
  assert.match(render(96), /Example +150 +● On/);
  assert.match(render(96), /first +100 +Declared/);
  assert.match(render(96), /second +50 +Declared/);
  assert.match(render(48), /second +50/);
  menu.handleInput!("p");
  assert.match(render(96), /│.*two tools/);
});

test("the bundled rule footer follows selection and wraps without duplicating split preview", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-rule-footer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nav: Navigation = { tab: "Instructions", selected: { Instructions: "group:delegation" }, split: false };
  let menu!: Component;
  const terminal = { columns: 54, rows: 24 };
  const ctx = { getSystemPromptOptions: () => ({}), ui: { custom: async (factory: any) => {
    menu = factory({ terminal, requestRender() {} }, theme, getKeybindings(), () => {});
  } } } as unknown as ExtensionCommandContext;
  const panel = await modelPanel(ctx, dir, { ...defaultPreset(), name: "Draft" });
  const [first, second] = panel.items.find(item => item.id === "group:delegation")!.children!;
  await preview(ctx, nav, panel);
  const render = () => {
    const lines = menu.render(terminal.columns);
    assert.ok(lines.length <= terminal.rows - 2 && lines.every(line => visibleWidth(line) <= terminal.columns));
    return stripVTControlCharacters(lines.join("\n"));
  };
  const footer = () => render().split(/^  ──.*$/m).at(-1)!.replace(/\s+/g, " ");
  menu.handleInput!("\r");
  assert.match(footer(), /Bundled rules add/);
  menu.handleInput!("\x1b[B");
  assert.ok(footer().includes(first.raw));
  menu.handleInput!("\x1b[B");
  assert.ok(footer().includes(second.raw));
  assert.match(render(), /› +Delegate implementation/);
  panel.note = "Forced prompt overrides these rules.";
  assert.match(footer(), /Forced prompt/);
  assert.ok(footer().includes(second.raw));
  terminal.rows = 16;
  terminal.columns = 80;
  assert.match(render(), /› +Delegate implementation/);
  assert.match(footer(), /… v to read.*Enter mark off.*Space mark off.*Tab section.*Esc close/);
  menu.handleInput!("v");
  assert.match(render(), /Read-only/);
  menu.handleInput!("\x1b");
  terminal.rows = 32;
  terminal.columns = 120;
  menu.handleInput!("p");
  assert.match(render(), /│ +When the/);
  assert.doesNotMatch(footer(), /When the/);
});

test("long Startup labels leave room for states and token counts at 76 columns", async () => {
  const nav: Navigation = { tab: "Startup", selected: {}, split: false };
  let menu!: Component;
  const ctx = { ui: { custom: async (factory: any) => {
    menu = factory({ terminal: { columns: 76, rows: 24 }, requestRender() {} }, theme, getKeybindings(), () => {});
  } } } as unknown as ExtensionCommandContext;
  const item = { label: "Long instruction label ".repeat(3), source: "prompt", raw: "" };
  await preview(ctx, nav, { title: "Editing preset", summary: "", items: [
    { ...item, id: "parent", state: "mixed", chars: 4936 },
    { ...item, id: "off", state: "off", chars: 0 },
    { ...item, id: "child", state: "off", inherited: true, chars: 0 },
  ] });
  for (const width of [76, 104]) {
    const lines = menu.render(width);
    assert.ok(lines.every(line => visibleWidth(line) <= width));
    const text = stripVTControlCharacters(lines.join("\n"));
    assert.match(text, /Partial +━{16} +1,234 *$/m);
    assert.match(text, /Excluded +·{16} +0 *$/m);
    assert.match(text, /Inherited +·{16} +0 *$/m);
  }
});

test("section headings never take keyboard focus or push the selected row out of the viewport", async () => {
  const nav: Navigation = { tab: "Presets", selected: {}, split: false };
  let menu!: Component;
  const terminal = { columns: 76, rows: 24 };
  const ctx = { ui: { custom: async (factory: any) => {
    menu = factory({ terminal, requestRender() {} }, theme, getKeybindings(), () => {});
  } } } as unknown as ExtensionCommandContext;
  await preview(ctx, nav, {
    title: "Active preset  Default", summary: "test/model",
    items: Array.from({ length: 25 }, (_, i) => ({
      id: String(i), section: i % 5 ? undefined : ["Group " + i, "Cost"],
      label: `Item ${i} 界`, value: i === 0 ? "on" : "Default", source: "fixture", raw: "Full view", preview: "Short preview",
    })),
  });
  const render = () => {
    const lines = menu.render(terminal.columns);
    assert.ok(lines.every(line => visibleWidth(line) <= terminal.columns));
    assert.ok(lines.length <= terminal.rows - 2);
    return stripVTControlCharacters(lines.join("\n"));
  };
  assert.match(render(), /Item 0 界 +on/, "a preset named on is not a switch");
  for (let i = 0; i < 25; i++) {
    assert.equal(nav.selected.Presets, String(i));
    assert.ok(render().includes(`› Item ${i} 界`));
    menu.handleInput!("\x1b[B");
  }
  assert.match(render(), /25 of 25/);
  terminal.columns = 96;
  menu.handleInput!("p");
  assert.match(render(), /│.*Short preview/);
  menu.handleInput!("v");
  assert.match(render(), /Full view/);
  menu.handleInput!("\x1b");
  menu.handleInput!("\x1b[H");
  assert.match(render(), /› Item 0/);
});

test("preview exposes mixed/inherited states and reads full branches without changing exclusions", async () => {
  const roots = branches([{ role: "system", content: `<project_instructions path="/example/AGENTS.md">\n# Rules\n- keep\n- omit\n${Array.from({ length: 45 }, (_, i) => `- Instruction ${i}`).join("\n")}\n</project_instructions>\n` }]);
  const nodes = flatten(roots);
  const omit = nodes.find((node) => node.raw === "- omit\n")!;
  const disabled = [omit.exclusion];
  const expanded = new Set<string>();
  let saves = 0;
  let closed = false;
  let menu!: Component;
  const terminal = { rows: 40, columns: 100 };
  const nav: Navigation = { tab: "Startup", split: false, selected: {} };
  const ctx = { isIdle: () => true, ui: { custom: async (factory: any) => {
    menu = factory({ terminal, requestRender() {} }, theme, getKeybindings(), (action?: () => void) => {
      if (!action) closed = true;
      else { action(); void open(); }
    });
  } } } as unknown as ExtensionCommandContext;
  const open = (captured = false) => preview(ctx, nav, startupPanel(roots, [], disabled, expanded, () => { saves++; }, captured));
  await open();
  const render = (width = 100) => {
    const lines = menu.render(width);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    assert.ok(lines.length <= terminal.rows - 2, `fits terminal: ${lines.length}/${terminal.rows}`);
    return stripVTControlCharacters(lines.join("\n"));
  };
  const key = (data: string) => { menu.handleInput!(data); return render(); };
  assert.match(render(), /PROVISIONAL STARTUP/);
  assert.match(render(), /System instructions.*Partial/);
  assert.match(render(), /some items in this group are excluded/);
  key("\x1b[32u"); // Encoded Space disables the parent.
  assert.match(render(), /System instructions.*Excluded/);
  key("\x1b[C"); // Expand.
  key("\x1b[B"); // Select inherited child.
  assert.match(render(), /Excluded by parent/);
  key(" ");
  assert.equal(disabled.length, 2, "inherited exclusions cannot be toggled independently");
  key("\x1b[D"); // Left returns to the parent, not a no-op.
  key(" ");
  assert.equal(disabled.length, 1);
  assert.match(render(), /Partial/);
  key("\x1b[D"); // Collapse while retaining mixed state.
  assert.doesNotMatch(render(), /AGENTS\.md/);
  const before = structuredClone(disabled);
  const saved = saves;
  key("\x1b[118u"); // Encoded v opens a reader, not selectable YAML lines.
  assert.match(render(), /\[Original text\]/);
  assert.match(render(), /Source: prompt/);
  assert.match(render(), /# Rules/);
  assert.match(render(), /exclusions not applied/);
  assert.doesNotMatch(render(), /^→ /m);
  assert.ok(render().includes("Instruction 15"), "reader uses more than twelve content lines");
  key("\x1b[6~"); // Page down.
  assert.doesNotMatch(render(), /# Rules/);
  key("\x1b[F"); // End.
  assert.match(render(), /Instruction 44/);
  const bottom = render();
  assert.equal(key("\x1b[B"), bottom, "scroll at end does not wrap to start");
  terminal.rows = 24;
  render(48);
  render(24);
  terminal.rows = 40;
  key("\t");
  assert.match(render(), /\[Normalized YAML\]/);
  assert.match(render(), /sections:/);
  key("\x1b[H"); // Home.
  key("\x1b");
  assert.match(render(), /› .*System instructions.*Partial/);
  assert.deepEqual(disabled, before, "reading does not change filters");
  assert.equal(saves, saved, "reading does not persist spurious changes");
  key("\x1b");
  assert.equal(closed, true);

  await open(true);
  assert.match(render(), /Captured snapshot/);
  assert.doesNotMatch(render(), /May change before/);
});
