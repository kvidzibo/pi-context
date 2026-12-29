import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { preview, tabs, type Navigation, type Panel } from "../src/preview.ts";
import { modelPanel } from "../src/models.ts";
import { defaultPreset } from "../src/preferences.ts";
import { startupPanel } from "../src/tree.ts";
import { branches, flatten } from "../src/startup.ts";

initTheme("dark");
const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s };

async function layoutMenu(nav: Navigation, panel: Panel, style = theme, rows = 34) {
  let menu!: Component;
  const terminal = { columns: 252, rows };
  const ctx = { ui: { custom: async (factory: any) => {
    menu = factory({ terminal, requestRender() {} }, style, getKeybindings(), () => {});
  } } } as unknown as ExtensionCommandContext;
  await preview(ctx, nav, panel);
  return menu;
}

test("wide menus keep the selection and summary compact when preview opens", async () => {
  for (const tab of tabs) {
    const nav: Navigation = { tab, selected: {}, split: false };
    if (tab === "Live") nav.live = { split: false, expanded: new Set(), flat: false };
    const menu = await layoutMenu(nav, {
      title: "Summary", summary: "42 tokens",
      live: nav.live && { total: 42, percent: 25, flat: false, sort() {} },
      items: [{ id: "sample", label: "Sample 界", value: "on", source: "fixture", raw: "Details",
        chars: tab === "Capture" || tab === "Settings" || nav.live ? undefined : 168, liveTokens: nav.live && 42 }],
    });
    const render = (width: number) => {
      const lines = menu.render(width).map(stripVTControlCharacters);
      assert.ok(lines.every(line => visibleWidth(line) <= width), `${tab} at ${width}`);
      return { header: lines.find(s => s.includes("Summary"))!, row: lines.find(s => s.includes("›"))!, lines };
    };
    const wide = render(252);
    assert.ok(visibleWidth(wide.row) <= 102 && wide.row.includes("Sample 界"), tab);
    assert.ok(visibleWidth(wide.header) <= 102 && wide.header.includes("42 tokens"), tab);
    if (nav.live) assert.match(wide.header, /█.*25.0% used/);
    else assert.match(wide.header, /Summary   │   42 tokens/);
    menu.handleInput!("p");
    const split = render(252);
    assert.equal(split.header, wide.header);
    assert.ok(split.row.startsWith(wide.row + "  │  "), tab);
    assert.ok(split.lines.some(line => line.includes("│  Details")), tab);
    for (const width of [48, 80, 104]) assert.match(render(width).row, /Sample 界/);
  }
});

test("linked presets retain counts and active status before long names", async () => {
  const menu = await layoutMenu({ tab: "Presets", selected: {} }, {
    title: "Presets", summary: "", items: [
      { id: "preset:long", label: "min " + "界".repeat(50), badge: "active", chars: 5000, value: "-10%",
        preset: { branch: "├", note: "2 overrides" }, source: "", raw: "" },
      { id: "preset:worker", label: "worker", launchTools: "read, bash", chars: 4000, value: "-20%",
        preset: { branch: "└", note: "14 overrides" }, source: "", raw: "" },
      { id: "preset:Lean", label: "Lean", chars: 3200, value: "-25%",
        preset: { note: "Independent" }, source: "", raw: "" },
      { id: "preset:template", label: "Bundled · Light Worker", purpose: "Research and tests", launchTools: "read, bash", chars: 1600, value: "-74%",
        preset: "template", source: "", raw: "" },
    ],
  });
  for (const width of [64, 80, 104, 140]) {
    const lines = menu.render(width).map(stripVTControlCharacters);
    assert.ok(lines.every(line => visibleWidth(line) <= width));
    const row = (name: string) => lines.find(line => line.includes(name))!;
    const column = (name: string, text: string) => visibleWidth(row(name).slice(0, row(name).indexOf(text)));
    assert.match(row("├─"), /min .*… ✓ +2 overrides .*1,250 +-10%/);
    assert.match(row("└─"), /worker +14 overrides .*1,000 +-20%/);
    assert.match(row("Lean"), /Lean +Independent .*800 +-25%/);
    assert.match(row("Light Worker"), /Bundled · Light Worker +Research and tests .*400 +-74%/);
    const purposes = [["├─", "2 overrides"], ["└─", "14 overrides"], ["Lean", "Independent"], ["Light Worker", "Research"]];
    assert.equal(new Set(purposes.map(([name, text]) => column(name, text))).size, 1);
    if (width >= 80) assert.equal(column("└─", "read, bash"), column("Light Worker", "read, bash"));
  }
  for (const width of [36, 48]) {
    const row = menu.render(width).find(line => line.includes("Lean"))!;
    assert.match(row, /Lean.* 800/);
    assert.ok(visibleWidth(row) <= width);
  }
});

test("pending preset updates remain visible with long names", async () => {
  const menu = await layoutMenu({ tab: "Presets", selected: {} }, {
    title: "Presets", summary: "", items: [
      { id: "preset:one", label: "One", chars: 3200, value: "-10%",
        preset: { branch: "├", note: "0 overrides", updates: 1 }, source: "", raw: "" },
      { id: "preset:two", label: "Two " + "界".repeat(50), badge: "active", chars: 54500, value: "-25%",
        preset: { branch: "└", note: "2 overrides", updates: 2 }, source: "", raw: "" },
    ],
  });
  for (const width of [36, 40, 48, 64, 88, 104]) {
    const lines = menu.render(width).map(stripVTControlCharacters);
    assert.ok(lines.every(line => visibleWidth(line) <= width));
    const one = lines.find(line => line.includes("├─"))!;
    const two = lines.find(line => line.includes("└─"))!;
    assert.match(one, width >= 48 ? /One.*⚠ 1 update / : /⚠ 1 /);
    assert.match(two, /Two .*⚠ 2 +✓ /);
  }
});

test("model assignments align preset names with the heading", async () => {
  const model = "provider/model-界-long-4-5";
  const menu = await layoutMenu({ tab: "Presets", selected: {}, split: false }, {
    title: "Active preset", summary: model, items: [
      { section: ["Model assignments", "Preset"], id: "model:" + model, label: model, badge: "current", value: "Minimal", source: "", raw: "" },
      { id: "model:other/model", label: "other/model", value: "Long custom preset name", source: "", raw: "" },
    ],
  });
  const lines = menu.render(252).map(stripVTControlCharacters);
  const columns = lines.flatMap(line => {
    const start = line.search(/\bPreset\b|Minimal|Long custom preset name/);
    return start < 0 ? [] : [visibleWidth(line.slice(0, start))];
  });
  assert.deepEqual(columns, Array(3).fill(visibleWidth("     " + model + "  Current    ")));

  // A long preset name must not squeeze the current model on a different row.
  for (const width of [55, 56, 64]) assert.ok(menu.render(width).some(line => line.includes(model + "  Current")));
  menu.handleInput!("p");
  assert.ok(menu.render(104).some(line => line.includes(model + "  Current")));
});

test("Capture keeps the full destination when it fits, including long temporary roots", async () => {
  const folder = "/tmp/pi-context-" + "a".repeat(36);
  const destination = { id: "directory", label: "Save to", value: folder, source: "", raw: "" };
  const menu = await layoutMenu({ tab: "Capture", selected: {}, split: false }, {
    title: "Request capture", summary: "○ Off", items: [
      destination, { id: "output", label: "File format", value: "Normalized YAML", source: "", raw: "" },
    ],
  });
  for (const width of [80, 252]) {
    if (width === 252) destination.value = "/private/var/folders/" + "x".repeat(35) + folder;
    const lines = menu.render(width);
    const start = lines.find(line => line.includes("Save to"))!.indexOf(destination.value);
    assert.ok(start > 0 && start < 32);
    assert.equal(lines.find(line => line.includes("File format"))!.indexOf("Normalized YAML"), start);
  }
});

test("Instructions uses available space for long shared-folder paths", async () => {
  const root = "/tmp/" + "long-root-".repeat(6);
  const items = [
    { id: "rulesDir", label: "Rule files", value: root + "/model-rules", source: "", raw: "" },
    { id: "agentsDir", label: "AGENTS.md replacements", value: root + "/model-agents", source: "", raw: "" },
  ];
  const menu = await layoutMenu({ tab: "Instructions", selected: {}, split: false }, {
    title: "Instructions", summary: "", items,
  });
  for (const width of [120, 252]) {
    const lines = menu.render(width);
    for (const item of items) {
      assert.ok(lines.some(line => line.includes(item.label) && line.includes(item.value)), item.id);
    }
  }
});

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

test("automatic previews use spare width without squeezing the list and follow resizes until toggled", async () => {
  for (const tab of ["Instructions", "Startup"] as const) {
    const menu = await layoutMenu({ tab, selected: {} }, {
      title: "Draft", summary: "", items: [
        { id: "rule:first", label: "First", source: "fixture", raw: "First excerpt", chars: 100 },
        { id: "rule:next", label: "Next", source: "fixture", raw: "Next excerpt", chars: 80 },
      ],
    });
    const render = (width: number) => menu.render(width).map(stripVTControlCharacters).join("\n");
    const threshold = tab === "Instructions" ? 129 : 137;
    const below = render(threshold - 1);
    assert.match(below, /\n  First excerpt\n/);
    const beside = render(threshold);
    assert.ok(beside.includes(below.split("\n").find(line => line.includes("›"))! + "  │"));
    assert.match(beside, /│  First excerpt/);
    assert.match(beside, /p preview below/);
    assert.equal(beside.match(/fixture/g)?.length, 1);
    menu.handleInput!("\x1b[B");
    const next = render(180);
    assert.match(next, /│  Next excerpt/);
    assert.equal(next.match(/excerpt/g)?.length, 1);
    assert.match(render(100), /\n  Next excerpt\n/);
    assert.equal(render(180), next);
    menu.handleInput!("p");
    assert.match(render(180), /\n  Next excerpt\n/);
    assert.match(render(180), /p side preview/);
    menu.handleInput!("p");
    assert.match(render(100), /│  Next excerpt/);
    assert.match(render(70), /\n  Next excerpt\n/);
  }
});

test("automatic side previews keep text visible on short terminals with long paths", async () => {
  const menu = await layoutMenu({ tab: "Startup", selected: {} }, {
    title: "Draft", summary: "", items: [
      { id: "first", label: "First", source: "/folder".repeat(50), raw: "First line\nSecond line\nLast line" },
    ],
  }, theme, 16);
  assert.match(menu.render(140).map(stripVTControlCharacters).join("\n"), /│  First line/);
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

test("rule previews bold only the selected option in the footer, side pane and reader", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-rule-options-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ctx = { getSystemPromptOptions: () => ({}), ui: { select: async () => "Enable automation" } } as unknown as ExtensionCommandContext;
  const preset = { ...defaultPreset(), name: "Draft", bundledRules: ["git/merge-prs/never"] };
  const style = { ...theme, bold: (s: string) => "\x1b[1m" + s + "\x1b[22m" };
  for (const selected of [1, 2, 3, 0]) {
    const nav: Navigation = { tab: "Instructions", selected: { Instructions: "rule:git/merge-prs" }, split: false };
    const panel = await modelPanel(ctx, dir, preset, new Set(["group:git"]));
    const menu = await layoutMenu(nav, panel, style);
    for (const key of ["", "p", "v"]) {
      if (key) menu.handleInput!(key);
      const view = menu.render(180).join("\n");
      for (const option of ["1. Never merge PRs.", "2. Never merge PRs unless explicitly approved by the user."]) {
        assert.ok(view.includes(option));
        assert.equal(view.includes(style.bold(option)), option.startsWith(selected + "."));
      }
    }
    const git = panel.items.find(item => item.id === "group:git")!;
    await git.children!.find(item => item.id === nav.selected.Instructions)!.enter!();
  }

  preset.bundledRules = ["git/automatic-push-and-pr", "git/versioning"];
  const panel = await modelPanel(ctx, dir, preset, new Set(["group:git"]));
  const nav: Navigation = { tab: "Instructions", selected: { Instructions: "rule:git/automatic-push-and-pr" }, split: true };
  const git = panel.items.find(item => item.id === "group:git")!;
  const source = join("/long/path".repeat(6), "instructions", "git.md");
  const push = git.children!.find(item => item.id === nav.selected.Instructions)!;
  push.source = source;
  for (const rows of [24, 16]) {
    const menu = await layoutMenu({ ...nav, split: undefined }, panel, style, rows);
    const view = menu.render(130).map(stripVTControlCharacters);
    const beside = rows === 24;
    const text = beside ? view.map(line => line.split("│")[1]?.trim()).join(" ") : view.join(" ").replace(/\s+/g, " ");
    for (const option of push.ruleOptions!) assert.ok(text.includes(option.text), text);
    assert.ok(view.some(line => line.includes(beside ? "p preview below" : "p side preview")));
    menu.handleInput!("p");
    assert.ok(menu.render(130).map(stripVTControlCharacters).some(line => line.includes(beside ? "p side preview" : "p preview below")));
  }
  for (const [rows, columns, split] of [[24, 90, true], [21, 90, true], [14, 100, false]] as const) {
    const menu = await layoutMenu({ ...nav, split }, panel, style, rows);
    const compact = menu.render(columns).join("\n");
    assert.ok(compact.includes("1. Explicit approval"));
    assert.ok(compact.includes(style.bold("2. Automatic after review")));
    if (split) {
      const pane = compact.split("\n").map(line => line.split("│")[1]?.trim()).join("");
      assert.ok(pane.includes(join("instructions", "git.md")), pane);
    }
    assert.match(stripVTControlCharacters(compact), /v full view|v to read/);
  }
  const menu = await layoutMenu(nav, panel, style, 24);
  menu.handleInput!("v");
  const reader = menu.render(80).map(line => stripVTControlCharacters(line).trim()).join("");
  assert.ok(reader.includes("Source:") && reader.includes(source), reader);
  assert.match(reader, /2\. Shared repos: After review loop, push/);

  nav.selected.Instructions = "rule:git/versioning";
  const short = await layoutMenu({ ...nav, split: false }, panel, style, 14);
  const footer = short.render(100).join("\n");
  assert.ok(footer.includes("1. Suggest bump") && footer.includes("2. Ask before bumping"));
  assert.ok(footer.includes(style.bold("3. Automatic when needed")));
});

test("Startup previews follow selection, preserve notes and switch to the side without duplication", async () => {
  const menu = await layoutMenu({ tab: "Startup", selected: {}, split: false }, {
    title: "Editing preset", summary: "", items: [
      { id: "first", label: "First", source: "prompt", raw: "Excluded text\x1b[2J\n" + "界".repeat(5000), state: "off" },
      { id: "next", label: "Next", source: "tool", raw: "Original", preview: "Replacement", override: {} },
    ],
  });
  const render = (width: number) => {
    const lines = menu.render(width);
    assert.ok(lines.length <= 32 && lines.every(line => visibleWidth(line) <= width));
    return lines.map(stripVTControlCharacters).join("\n");
  };
  const narrow = render(48);
  assert.match(narrow, /Pres \[Start\] Rules Ext Rec Live/);
  assert.match(narrow, /Excluded from startup[\s\S]*Excluded text\\u001b\[2J[\s\S]*界…[\s\S]*Tab section +p full view/);
  menu.handleInput!("\x1b[B");
  assert.match(render(100), /\n  Replacement\n/);
  assert.doesNotMatch(render(100), /Original|Excluded text/);
  menu.handleInput!("p");
  assert.match(render(100), /│ +Replacement/);
  assert.equal(render(100).match(/Replacement/g)?.length, 1);
  assert.match(render(48), /\n  Replacement\n/);
  menu.handleInput!("v");
  assert.match(render(100), /Original text[\s\S]*\n +Original *\n/);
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
  assert.doesNotMatch(render().split(/^  ──/m)[0], /AGENTS\.md/);
  assert.match(render(), /<project_instructions path="\/example\/AGENTS\.md">/);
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

test("content previews show tabs as spaces but escape other controls and tabs in labels", async () => {
  const menu = await layoutMenu({ tab: "Startup", selected: {} }, {
    title: "Startup", summary: "",
    items: [{ id: "file", label: "a\tb", source: "fixture", raw: "if (ok) {\n\treturn \x1b[2J;\n}" }],
  });
  const check = (width: number) => {
    const lines = menu.render(width).map(stripVTControlCharacters);
    assert.ok(lines.every(line => visibleWidth(line) <= width));
    const text = lines.join("\n");
    assert.match(text, / {4}return \\u001b\[2J;/);
    assert.match(text, /a\\u0009b/);
    assert.doesNotMatch(text, /\\u0009return/);
  };
  check(80); // Footer excerpt.
  check(252); // Side pane.
  menu.handleInput!("v");
  check(80); // Full view.
});
