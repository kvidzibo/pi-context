import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bundledTexts, parseBundledRules } from "../src/instructions.ts";
import { expandPreset, loadBundles, portablePreset } from "../src/bundles.ts";
import { createAgentSession, createEventBus, DefaultResourceLoader, getDocsPath, ModelRuntime, SessionManager, SettingsManager,
  createCodemodeExtension, type ExtensionAPI, type ExtensionCommandContext, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { defaultPreset, loadPreferences, saveCodemodeOnly, saveFooter, savePreferences, validPresets, type Preset } from "../src/preferences.ts";
import { readCatalog, saveCatalog } from "../src/catalog.ts";
import { customize, editedLink, linkedSettings, overrideLabel, resolveLink, stored } from "../src/links.ts";
import { extensionsPanel } from "../src/extensions.ts";
import { currentLoadout, reloadExtensions } from "../src/reload.ts";
import { branches, filterStartup } from "../src/startup.ts";
import { startupCosts } from "../src/breakdown.ts";
import { isPiCodemode } from "../src/codemode.ts";
import { declarationOverride, descriptionFor, setDescription } from "../src/descriptions.ts";
import { projectedStartup } from "../src/projection.ts";
import { startupPanel } from "../src/tree.ts";
import { currentProfile, modelPanel, modelRules, provisionalPrompt, replacementSource } from "../src/models.ts";

function preset(): Preset {
  return { name: "Coding", rules: "auto", agents: "auto", disabled: [], disabledExtensions: [], models: ["one/model", "two/model"] };
}

test("launch tool selection is a nonempty list of distinct core tool names", () => {
  for (const launchTools of [[], null, "all", ["*"], ["+bash"], ["read,bash"], ["read", "read"], ["extension"]]) {
    assert.equal(validPresets([{ ...preset(), launchTools }]), false);
  }
  const p = { ...preset(), launchTools: ["bash", "read"] };
  assert.ok(validPresets([p]));
  assert.deepEqual(expandPreset(portablePreset(p, "/agent").preset, "/agent").launchTools, p.launchTools);
});

test("Minimal uses shorter rules and leaves progress updates and context guidance opt-in", () => {
  const minimal = loadBundles("/agent", []).find(b => b.id === "minimal")!.preset;
  const rules = bundledTexts(minimal.bundledRules!);
  assert.ok(rules.includes("Make the smallest correct change."));
  assert.ok(rules.includes("Consider generic solutions first. Prefer the simplest approach that avoids unnecessary coupling and special cases."));
  assert.ok(rules.some(rule => rule.endsWith("For skipped preference questions, state and use the default.")));
  const optional = bundledTexts(["communication/progress-updates", "communication/rule-drafting"]);
  assert.equal(optional.length, 2);
  for (const rule of optional) assert.ok(!rules.includes(rule));
  const [rule] = optional;
  assert.match(rule, /roughly every 60 seconds\. Skip updates when nothing changes\. Continue without waiting for a reply\./);
});

test("compact parameters are enabled only in bundled Minimal and survive local saves and portable round trips", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-compact-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const bundles = loadBundles(dir, []);
  assert.deepEqual(bundles.filter(b => Object.hasOwn(b.preset, "compactParameters")).map(b => b.id), ["minimal"]);
  assert.equal(bundles.find(b => b.id === "minimal")!.preset.compactParameters, true);
  const off: Preset = { ...preset(), name: "Full", models: [], rules: [], agents: "original" };
  const on: Preset = { ...off, name: "Compact", compactParameters: true };
  assert.ok(!Object.hasOwn(defaultPreset(), "compactParameters"));
  await savePreferences(path, [], undefined, { previous: [], next: [off, on] });
  assert.deepEqual((await loadPreferences(path)).presets, [off, on]);
  for (const p of [off, on]) {
    const { preset: data, omitted } = portablePreset(p, dir);
    assert.deepEqual(omitted, []);
    assert.deepEqual(expandPreset(JSON.parse(JSON.stringify(data)), "/other"), p);
  }
});

test("linked presets inherit compact parameters, persist boolean overrides and reset to the bundle", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-compact-link-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const bundles = loadBundles(dir, []);
  const bases = ["minimal", "worker"].map(id => bundles.find(b => b.id === id)!);
  const copies = bases.map(({ id, preset }) => customize(preset, id, `My ${id}`));
  const inherited = copies.map(linkedSettings);
  await savePreferences(path, [], undefined, { previous: [], next: inherited });
  const { presets: [minimal, worker] } = await readCatalog(path, dir);
  assert.equal(minimal.compactParameters, true);
  assert.ok(!Object.hasOwn(worker, "compactParameters"));
  const drafts = [{ ...minimal }, { ...worker, compactParameters: true as const }];
  delete drafts[0].compactParameters;
  const overrides = drafts.map((draft, i) => editedLink(draft, bases[i].preset));
  for (const [i, value] of [false, true].entries()) {
    const [override] = overrides[i].link.overrides;
    assert.deepEqual(overrides[i].link.overrides, [{ kind: "compactParameters", value }]);
    assert.equal(overrideLabel(override), "Compact tool parameters");
  }
  await savePreferences(path, [], undefined, { previous: inherited, next: overrides });
  assert.deepEqual((await loadPreferences(path)).presets, overrides);
  const { presets: [full, compact] } = await readCatalog(path, dir);
  assert.ok(!Object.hasOwn(full, "compactParameters"));
  assert.ok(!Object.hasOwn(portablePreset(full, dir).preset, "compactParameters"));
  assert.equal(compact.compactParameters, true);
  const reset = [full, compact].map((p, i) => {
    const local = structuredClone(linkedSettings(p));
    local.link.overrides.splice(0, 1);
    const base = bases[i].preset;
    const { preset } = resolveLink(local, base);
    assert.equal(Object.hasOwn(preset, "compactParameters"), i === 0);
    assert.deepEqual(editedLink({ ...preset, link: p.link }, base), local);
    return local;
  });
  await savePreferences(path, [], undefined, { previous: overrides, next: reset });
  assert.deepEqual((await loadPreferences(path)).presets, inherited);
});

test("compact parameters reject noncanonical preset and nonboolean override values", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-compact-invalid-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const p = { ...defaultPreset(), name: "Custom" };
  const data = portablePreset(p, dir).preset;
  const linked = { name: p.name, models: [], link: { bundle: "minimal", approved: [], overrides: [] } };
  const rejectStored = async (preset: unknown) => {
    await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [preset] }));
    const saved = await loadPreferences(path);
    assert.equal(saved.presets, undefined);
    assert.deepEqual(saved.invalidPresets, [preset]);
  };
  for (const value of [false, null, "true", 1, {}]) {
    assert.equal(validPresets([{ ...p, compactParameters: value }]), false);
    assert.throws(() => expandPreset({ ...data, compactParameters: value } as typeof data, dir), /Invalid bundled preset/);
  }
  await rejectStored({ ...p, compactParameters: false });
  await rejectStored({ ...linked, compactParameters: true });
  for (const override of [{}, ...[null, "true", 1, {}].map(value => ({ value }))]) {
    await rejectStored({ ...linked, link: { ...linked.link, overrides: [{ kind: "compactParameters", ...override }] } });
  }
});

test("extension allowlists validate separately from deny entries and provider-only launches", () => {
  const p = { ...preset(), launchExtensions: "providers" as const, allowedExtensions: ["/local", "builtin:llama.cpp"] };
  assert.ok(validPresets([p, { ...p, name: "Empty", models: [], allowedExtensions: [] }]));
  assert.equal(validPresets([{ ...p, disabledExtensions: ["/other"] }]), false);
  for (const allowedExtensions of [null, "all", ["relative"], ["builtin:"], ["builtin:foo/bar"], ["agent:extensions/a"], ["/duplicate", "/duplicate"]]) {
    assert.equal(validPresets([{ ...p, allowedExtensions }]), false);
  }
});

test("portable allowlists retain builtin IDs and stay active even when all paths are omitted", () => {
  const p = { ...preset(), rules: [], agents: "original", launchExtensions: "providers" as const };
  const builtins = ["builtin:codemode", "builtin:llama.cpp"];
  const { preset: data, omitted } = portablePreset({ ...p,
    allowedExtensions: [...builtins, "/agent/extensions/foo.ts", "/private/foo.ts"] }, "/agent");
  assert.deepEqual(data.allowedExtensions, [...builtins, "agent:extensions/foo.ts"]);
  assert.doesNotMatch(JSON.stringify({ data, omitted }), /private/);
  assert.deepEqual(omitted, ["local extension"]);
  const copy = expandPreset(data, "/other");
  assert.equal(copy.launchExtensions, "providers");
  assert.deepEqual(copy.allowedExtensions, [...builtins, "/other/extensions/foo.ts"]);
  for (const allowedExtensions of [undefined, [], ["/private/foo.ts"]]) {
    const exported = portablePreset({ ...p, allowedExtensions }, "/agent").preset;
    assert.deepEqual(expandPreset(exported, "/other").allowedExtensions, allowedExtensions && []);
  }
  for (const allowedExtensions of [["/private/foo.ts"], ["agent:extensions/../../private"], ["builtin:foo/bar"]]) {
    assert.throws(() => expandPreset({ ...data, allowedExtensions }, "/other"), /Invalid bundled preset/);
  }
});

test("portable presets retain exact extension and Pi identities without local assignments or personal files", () => {
  const [{ preset: minimal }] = loadBundles("/agent", [{ ...preset(), name: "Bundled · Minimal" }]);
  assert.equal(minimal.name, "Bundled · Minimal (2)");
  assert.ok(minimal.disabled.filter(d => d.source === "section:tools").every(d => d.text.trim().split("\n").length === 1));
  assert.deepEqual(minimal.codemode, { maxOutputTokens: 3000 });
  assert.ok(!minimal.disabled.some(d => d.source === "section:rules" && d.text.includes("Use codemode")));
  assert.deepEqual(minimal.descriptions?.map(d => d.source), ["builtin:read", "builtin:bash", "builtin:edit", "builtin:write", "builtin:codemode"]);
  assert.ok(minimal.disabled.some(d => d.text === `- Additional docs: ${getDocsPath()}\n`));
  const { preset: data, omitted } = portablePreset({ ...preset(), agents: "private.md", rules: ["private.md"],
    knownBundledRules: ["private"], disabledExtensions: ["/agent/extensions/foo.ts", "/private/foo.ts"],
    descriptions: [{ source: "/agent/npm/node_modules/@test/tool/index.ts", name: "tool", text: "Short" },
      { source: "/private/index.ts", name: "tool", text: "private" }],
    disabled: [...minimal.disabled, { source: "file:/private", text: "sensitive", count: 1, occurrence: 0 },
      { source: "section:rules", text: "Use /private/file", count: 1, occurrence: 0 },
      { source: "section:pinote_task_offers", text: "<pinote_task_offers>\nprivate\n</pinote_task_offers>", count: 1, occurrence: 0 }] }, "/agent");
  assert.equal(omitted.length, 7);
  assert.doesNotMatch(JSON.stringify(data), /private|sensitive|one\/model|\/agent\/|knownBundledRules/);
  assert.equal(data.agents, "original");
  assert.deepEqual(data.rules, []);
  const copy = expandPreset(data, "/other");
  assert.deepEqual(copy.disabled, minimal.disabled);
  assert.deepEqual(copy.disabledExtensions, ["/other/extensions/foo.ts"]);
  assert.deepEqual(copy.descriptions, [{ name: "tool", source: "/other/npm/node_modules/@test/tool/index.ts", text: "Short" }]);
  for (const invalid of [{ disabledExtensions: ["agent:extensions/../../private.ts"] }, { models: ["a/b"] },
    { bundledRules: ["unknown"] }, { rules: ["personal.md"] }, { agents: "auto" }]) {
    assert.throws(() => expandPreset({ ...data, ...invalid }, "/other"), /Invalid bundled preset/);
  }
});

const summary = (...rows: string[]) => "<tools>\n" + rows.map(row => "- " + row + "\n").join("") +
  "\nAdditional tools may be available.\n</tools>";
const readRow = "read: Read file contents";
const followUp = "pinote_create_follow_up: Create a user-approved Pinote follow-up linked to the current task";

test("Minimal filters exact tool rows across selection changes, preserving approval rules and declarations", () => {
  const [{ preset }] = loadBundles("/agent", []);
  const toolsAdded = [{ name: "pinote_list_tags" }, { name: "pinote_create_follow_up", parameters: { type: "object" } }];
  const rules = "<rules>\n- Use pinote_create_follow_up for explicitly approved follow-ups to the selected task.\n</rules>";
  const initial = { role: "system", content: "", sections: { tools: summary(readRow, "pinote_propose: Propose a new Pinote task for the user to accept") } };
  const selected = { role: "system", content: "", sections: { tools: summary(followUp, readRow, "pi_child: Launch a background agent"), rules }, toolsAdded };
  const image = summary("pinote_get_image: View an image attached to the active task", followUp);
  const previous = summary("pinote_get_image: View an image pasted into the active task", followUp);
  const user = { role: "user", content: image };
  const messages = [initial, user, selected, { role: "system", content: "", sections: { tools: previous } },
    { role: "system", content: "", sections: { tools: image } }];
  const before = structuredClone(messages);
  assert.deepEqual(filterStartup(messages, preset.disabled), [
    { ...initial, sections: { tools: "" } }, user, { ...selected, sections: { tools: "", rules } },
    { role: "system", content: "", sections: { tools: "" } },
    { role: "system", content: "", sections: { tools: "" } },
  ]);
  assert.deepEqual(messages, before);
});

test("Minimal keeps new, changed and repeated summaries; projection and filtering agree", () => {
  const [{ preset }] = loadBundles("/agent", []);
  const other = "custom: Never run on production";
  const custom = "read: Custom reader";
  for (const content of [summary(readRow, followUp), summary(other, followUp, custom), summary(readRow, readRow, followUp),
    summary(readRow, followUp).replace("Additional tools may be available.", "Custom footer")]) {
    const messages = [{ role: "system", content }];
    const roots = branches(messages);
    const [out] = filterStartup(messages, preset.disabled);
    assert.ok(!out.content.includes(followUp));
    if (content.includes(other)) {
      assert.ok(out.content.includes(other));
      assert.ok(out.content.includes(custom));
    } else if (content.includes("Custom footer")) assert.match(out.content, /Custom footer/);
    else if (content.includes(readRow + "\n- read:")) assert.equal(out.content.match(/Read file contents/g)?.length, 2);
    else assert.equal(out.content, "");
    assert.equal(startupCosts(roots, [], preset.disabled, "/agent").chars, out.content.length);
    assert.equal(startupPanel(roots, [], preset.disabled, new Set(), () => {}, false).startupChars, out.content.length);
    assert.deepEqual(filterStartup(messages, []), messages);
  }
});

test("equivalent saved tool exclusions stay valid and are restored together", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-tool-forms-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const tool = { name: "lookup", description: "Look up a record.", parameters: { type: "object" } };
  const forms = [tool, { ...tool, constrainedSampling: { type: "json_schema" } }].map(form =>
    ({ source: "tool:lookup", text: JSON.stringify(form), occurrence: 0, count: 1 }));
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], presets: [{ name: "Mine", models: [],
    link: { bundle: "minimal", approved: [], overrides: forms.map(entry => ({ kind: "exclusion", value: true, entry })) } }] }));
  const [{ disabled }] = (await readCatalog(path, dir)).presets;
  const others = disabled.filter(entry => entry.source !== "tool:lookup");
  assert.equal(disabled.length, others.length + 2);
  const roots = branches([{ role: "system", content: "", toolsAdded: [tool] }]);
  const row = () => startupPanel(roots, [], disabled, new Set(), () => {}, false).items.flatMap(item => [item, ...item.children ?? []])
    .find(item => item.source === "tool:lookup")!;
  assert.equal(row().state, "off");
  row().space!();
  assert.deepEqual(disabled, others);
  assert.equal(row().state, "on");
});

function legacyMinimal() {
  const rows = [readRow, "bash: Execute bash commands (ls, grep, find, etc.)",
    "edit: Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
    "write: Create or overwrite files"];
  const restored = (text: string) => ({ kind: "exclusion", value: false, entry: { source: "section:tools", text, occurrence: 0, count: 1 } });
  const minimal = { name: "Mine", models: [], link: { bundle: "minimal", approved: [],
    overrides: [restored(summary(...rows)), restored(summary(...rows, "codemode: Run JavaScript that calls other tools"))] } };
  return { rows, minimal };
}

test("linked Minimal keeps restored whole summaries editable as individual rows on the next save", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-summary-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const { rows, minimal } = legacyMinimal();
  const old = JSON.stringify({ version: 1, disabled: [], presets: [minimal] });
  await writeFile(path, old);
  const catalog = await readCatalog(path, dir);
  assert.equal(await readFile(path, "utf8"), old);
  const [mine] = catalog.presets;
  assert.equal(mine.link!.overrides.length, 6);
  const messages = [{ role: "system", content: summary(...rows) }];
  assert.deepEqual(filterStartup(messages, mine.disabled), messages);
  await saveCatalog(path, catalog, catalog.presets);
  await assert.rejects(saveCatalog(path, catalog, [...catalog.presets, preset()]), /another session/);
  const [saved] = (await readCatalog(path, dir)).presets;
  assert.deepEqual(saved, mine);
  assert.equal(filterStartup([{ role: "system", content: summary(followUp, ...rows) }], saved.disabled)[0].content, summary(...rows));
});

for (const position of ["before", "after"]) {
  test(`preset saves are blocked when an unavailable link comes ${position} a migrating Minimal copy`, async t => {
    const dir = await mkdtemp(join(tmpdir(), "pi-summary-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "context-settings.json");
    const { minimal } = legacyMinimal();
    const missing = { name: "Future", models: ["test/model"], link: { bundle: "future", approved: ["keep"],
      overrides: [{ kind: "compactParameters", value: true }] } };
    const presets = position === "before" ? [missing, minimal] : [minimal, missing];
    const old = JSON.stringify({ version: 1, disabled: [], presets });
    await writeFile(path, old);
    const warnings: string[] = [];
    const catalog = await readCatalog(path, dir, message => warnings.push(message));
    assert.match(warnings[0], /Missing bundle for Future/);
    assert.equal(catalog.presets[0].link!.overrides.length, 6);
    await assert.rejects(saveCatalog(path, catalog, [...catalog.presets, preset()]), /Missing bundle for Future/);
    assert.equal(await readFile(path, "utf8"), old);
  });
}

test("implementation and light reports are mutually exclusive Worker options", () => {
  const light = loadBundles("/agent", []).find(b => b.id === "light-worker")!.preset;
  const report = "worker/report-results";
  assert.deepEqual(bundledTexts([report]), ["Report changed files, checks run, results and blockers concisely."]);
  assert.ok(validPresets([light]));
  assert.equal(validPresets([{ ...light, bundledRules: [...light.bundledRules!, report] }]), false);
});

test("Worker trims only stock identities and tool summaries; private text stays local", () => {
  const worker = loadBundles("/agent", []).find(b => b.id === "worker")!.preset;
  const identities = worker.disabled.filter(d => d.source === "prompt" || d.source === "section:model");
  assert.equal(identities.length, 2);
  const summaries = worker.disabled.filter(d => d.source === "section:tools");
  assert.deepEqual(summaries.map(d => d.text.match(/^- /gm)?.length), [4, 5]);
  const filter = (content: string) => filterStartup([{ role: "system", content }], worker.disabled)[0].content;
  for (const { text } of [...identities, ...summaries]) {
    const custom = text.replace(/inside pi|GPT-6.3 Astra|Read file contents/, "Private");
    assert.notEqual(custom, text);
    assert.equal(filter(custom + "\n\nTask"), custom + "\n\nTask");
    assert.equal(filter(text.trimEnd() + "\n\nTask").trim(), "Task");
  }
  const disabled = identities.map(d => ({ ...d, text: d.text.replace(/inside pi|GPT-6.3 Astra/, "Private") }));
  const { preset, omitted } = portablePreset({ ...worker, disabled }, "/agent");
  assert.deepEqual(preset.disabled, []);
  assert.deepEqual(omitted, ["local exclusion", "local exclusion"]);
});

test("a Reviewer update cannot break Worker lookups in an already loaded extension", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bundle-update-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await symlink(fileURLToPath(new URL("../node_modules", import.meta.url)), join(dir, "node_modules"), "junction");
  for (const file of ["package.json", "src", "presets", "instructions"]) {
    await cp(new URL("../" + file, import.meta.url), join(dir, file), { recursive: true });
  }
  const load = async (src: string): Promise<typeof import("../src/catalog.ts")> =>
    import(pathToFileURL(join(dir, src, "catalog.ts")).href);
  const { readCatalog } = await load("src");
  const settings = join(dir, "context-settings.json");
  const first = await readCatalog(settings, dir);
  const worker = first.presets.find(p => p.name === "Bundled · Worker")!;
  const original = structuredClone(worker);
  worker.bundledRules!.pop();

  const path = join(dir, "presets/reviewer.json");
  const reviewer = JSON.parse(await readFile(path, "utf8"));
  reviewer.bundledRules.push("reviewer/new-check");
  await appendFile(join(dir, "instructions/reviewer.md"), "\n- **New check**: Test fixture. <!-- id:new-check -->\n");
  await writeFile(path, JSON.stringify(reviewer));
  await writeFile(settings, JSON.stringify({ version: 1, disabled: [], bundledModels: { worker: ["test/worker"] } }));

  const current = await readCatalog(settings, dir);
  assert.deepEqual(current.presets.find(p => p.models.includes("test/worker")), {
    ...customize(original, "worker", "worker"), models: ["test/worker"],
  });
  const checks = (catalog: typeof first) => catalog.presets.find(p => p.name === "Bundled · Reviewer")!.bundledRules;
  assert.deepEqual(checks(current), checks(first));
  await cp(join(dir, "src"), join(dir, "reloaded"), { recursive: true });
  const reloaded = await load("reloaded");
  assert.deepEqual(checks(await reloaded.readCatalog(settings, dir)), reviewer.bundledRules);
});

test("Reviewer opts into replacement with independently selectable static checks", () => {
  const reviewer = loadBundles("/agent", []).find(bundle => bundle.preset.name === "Bundled · Reviewer")!.preset;
  const compare = "reviewer/check-for-regressions";
  const trace = "reviewer/trace-failure-paths";
  assert.deepEqual(reviewer.tags, ["replace-review-methodology"]);
  assert.deepEqual(reviewer.bundledRules, ["security/protect-secrets", compare, trace,
    "reviewer/require-evidence", "reviewer/exclude-unrelated-issues", "reviewer/inspect-callers",
    "reviewer/check-for-dead-code", "reviewer/assess-correctness-and-security", "reviewer/reassess-prior-findings",
    "reviewer/review-fix-only-patches", "reviewer/check-generated-artifacts", "reviewer/inspect-nontext-changes"]);
  assert.equal(validPresets([{ ...reviewer, tags: ["\n"] }]), false);
  const [regression] = bundledTexts([compare]);
  assert.match(regression, /pinned base and head.*identical input and state/);
  assert.match(regression, /shared callers and guards in both/);
  assert.match(regression, /regression only if the change worsens the outcome/);
  const [paths] = bundledTexts([trace]);
  assert.match(paths, /guards, error handling or fallbacks/);
  assert.match(paths, /same assumption across related exits/);
  assert.match(paths, /retries, cancellation, timeouts, partial completion and cleanup/);
  assert.match(paths, /confirmed variants in the same pass.*grouping those that share a fix/);
  assert.deepEqual(bundledTexts([compare, trace]), [...bundledTexts([compare]), ...bundledTexts([trace])]);
});

test("old non-model keys disappear on catalog save without losing local or linked presets", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-model-keys-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const local = preset();
  const linked = { name: "Custom", link: { bundle: "worker", approved: [], overrides: [] }, models: [] };
  const write = async (key: string) => {
    const source = JSON.stringify({ version: 1, disabled: [], presets: [
      { ...local, models: [...local.models, "/agent/old"] }, { ...linked, models: [key] },
    ] });
    await writeFile(path, source);
    return source;
  };
  const source = await write("/agent/other");
  const catalog = await readCatalog(path, dir);
  assert.deepEqual(catalog.presets.slice(0, 2).map(stored), [local, linked]);
  assert.equal(await readFile(path, "utf8"), source);
  await write("/agent/changed");
  await assert.rejects(saveCatalog(path, catalog, catalog.presets), /another session/);
  const fresh = await readCatalog(path, dir);
  await saveCatalog(path, fresh, fresh.presets);
  assert.deepEqual((await loadPreferences(path)).presets, [local, linked]);
});

test("preset limits must be positive safe integers", () => {
  for (const maxOutputTokens of [0, -1, 1.5, "2000", 2 ** 53, undefined]) {
    assert.equal(validPresets([{ ...preset(), codemode: { maxOutputTokens } }]), false);
  }
});

test("legacy assignments become linked locals only on an explicit catalog save", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-assignments-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const bundledModels = {
    minimal: ["test/model", "/agent/other"], reviewer: ["/agent/old"], worker: ["fixture/worker"], "light-worker": ["fixture/light"], manager: ["fixture/manager"],
  };
  const locals = [{ ...preset(), name: "MiNiMaL" }, { ...preset(), name: "MINIMAL (2)", models: [] }];
  const contents = JSON.stringify({ version: 1, disabled: [], presets: locals, bundledModels });
  await writeFile(path, contents);
  const catalog = await readCatalog(path, dir);
  assert.equal(await readFile(path, "utf8"), contents);
  const copies = catalog.presets.filter(p => p.link);
  const templates = catalog.presets.filter(p => catalog.bundles.has(p.name));
  assert.equal(copies.length, Object.keys(bundledModels).length);
  for (const { id, preset: base } of loadBundles(dir, [])) {
    const name = id === "minimal" ? "minimal (3)" : id;
    assert.deepEqual(templates.find(p => p.name === base.name), base);
    assert.deepEqual(copies.find(p => p.name === name), {
      ...customize(base, id, name), models: bundledModels[id as keyof typeof bundledModels].filter(key => !key.startsWith("/")),
    });
  }
  const direct = catalog.presets.map(p => p === templates[0] ? { ...p, models: ["new/model"] } : p);
  await assert.rejects(saveCatalog(path, catalog, direct), /bundled preset/);
  assert.equal(await readFile(path, "utf8"), contents);
  await savePreferences(path, [], "vim");
  assert.deepEqual((await loadPreferences(path)).bundledModels, bundledModels);
  const next = catalog.presets.map(p => p.name === "reviewer" ? { ...p, models: [...p.models, "new/model"] } : p);
  await saveCatalog(path, catalog, next);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    version: 1, disabled: [], editor: "vim", presets: next.filter(p => !catalog.bundles.has(p.name)).map(stored),
  });
  assert.deepEqual((await readCatalog(path, dir)).presets, next);
  await assert.rejects(saveCatalog(path, catalog, next), /another session/);
});

test("catalog save compares both legacy and local assignments with the original file", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-stale-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const settings = { version: 1, disabled: [], presets: [preset()], bundledModels: { minimal: ["test/model"] } };
  await writeFile(path, JSON.stringify(settings));
  const catalog = await readCatalog(path, dir);
  for (const change of [{ bundledModels: { minimal: ["another/model"] } }, { presets: [] }]) {
    const contents = JSON.stringify({ ...settings, ...change });
    await writeFile(path, contents);
    await assert.rejects(saveCatalog(path, catalog, catalog.presets), /another session/);
    assert.equal(await readFile(path, "utf8"), contents);
  }
});

test("unknown, malformed or conflicting bundle assignments do not hide locals or break unrelated writes", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-unknown-bundle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const exclusion = { source: "prompt", text: "keep", occurrence: 0, count: 1 };
  for (const bundledModels of [null, { future: ["a/b"] }, { minimal: ["bad"] }, { minimal: ["one/model"] }]) {
    const settings = { version: 1, disabled: [exclusion], editor: "vim", presets: [preset()], bundledModels };
    await writeFile(path, JSON.stringify(settings));
    const loaded = await loadPreferences(path);
    assert.deepEqual(loaded.presets, settings.presets);
    assert.equal(loaded.editor, "vim");
    assert.equal(loaded.bundledModels, undefined);
    assert.deepEqual(loaded.invalidBundledModels, bundledModels);
    await assert.rejects(readCatalog(path, dir), /bundled assignments/);
    const catalog = await readCatalog(path, dir, message => assert.match(message, /bundled assignments/));
    assert.deepEqual(catalog.presets.filter(p => !catalog.bundles.has(p.name)), settings.presets);
    await assert.rejects(saveCatalog(path, catalog, catalog.presets), /bundled assignments/);
    const extra = { ...exclusion, text: "second" };
    await savePreferences(path, [extra], "code");
    await assert.rejects(savePreferences(path, [], undefined, { previous: [preset()], next: [] }), /bundled assignments/);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { ...settings, disabled: [exclusion, extra], editor: "code" });
  }
});

test("retired rules stay inert in saved presets without invalidating other rules", () => {
  const retired = ["communication/suggest-pinote-follow-ups", "environment/android-resource-management"];
  const active = "communication/number-questions";
  const bundledRules = [...retired, active];
  assert.ok(validPresets([{ ...preset(), bundledRules }]));
  assert.deepEqual(bundledTexts(bundledRules), bundledTexts([active]));
  for (const id of retired) assert.equal(validPresets([{ ...preset(), bundledRules: [id, id] }]), false);
});

test("preset writes retain global preferences and reject conflicting edits or unsafe files", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-presets-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const ignored = { source: "prompt", text: "keep", occurrence: 0, count: 1 };
  await savePreferences(path, [ignored], "code");
  await savePreferences(path, [], undefined, { previous: [], next: [preset()] });
  await savePreferences(path, [], "vim");
  const contents = await readFile(path, "utf8");
  assert.deepEqual(await loadPreferences(path), { version: 1, editor: "vim", disabled: [ignored], presets: [preset()] });
  await assert.rejects(savePreferences(path, [], undefined, { previous: [], next: [] }), /another session/);
  for (const next of [[preset(), { ...preset(), name: "Another" }], [{ ...preset(), name: "default" }],
    [{ ...preset(), knownBundledRules: [""] }],
    [{ ...preset(), bundledRules: ["git/unknown"] }], [{ ...preset(), bundledRules: ["git/independent-review", "git/independent-review"] }],
    [{ ...preset(), agents: "../outside.md" }], [{ ...preset(), agents: "example:unknown" }], [{ ...preset(), rules: ["/outside.md"] }]]) {
    await assert.rejects(savePreferences(path, [], undefined, { previous: [preset()], next }), /Invalid preset/);
  }
  assert.equal(await readFile(path, "utf8"), contents);
  const broken = [{ ...preset(), disabledExtensions: ["relative"] }];
  await writeFile(path, JSON.stringify({ version: 1, presets: broken, disabled: [ignored], editor: "vim" }));
  assert.deepEqual((await loadPreferences(path)).disabled, [ignored]);
  await savePreferences(path, [{ ...ignored, text: "second" }], "code");
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).presets, broken);
  assert.equal((await loadPreferences(path)).editor, "code");
  assert.equal((await loadPreferences(path)).disabled.length, 2);
  await assert.rejects(savePreferences(path, [], undefined, { previous: [], next: [] }), /invalid preset "Coding"/);
});

test("unrelated saves keep unknown and invalid settings", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-unknown-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const kept = { version: 1, disabled: [], future: { a: [1] }, codemodeOnly: ["one/model", 1] };
  await writeFile(path, JSON.stringify({ ...kept, footer: { icon: false, future: "x" } }));
  const saved = async () => JSON.parse(await readFile(path, "utf8"));
  assert.equal((await saveFooter(path, { usageBar: true })).icon, false);
  await savePreferences(path, [], "vim");
  await savePreferences(path, [], undefined, { previous: [], next: [preset()] });
  const next = { ...kept, editor: "vim", presets: [preset()] };
  assert.deepEqual(await saved(), { ...next, footer: { icon: false, future: "x", usageBar: true } });
  await saveFooter(path, null);
  assert.deepEqual(await saved(), { ...next, footer: { future: "x" } });
  await writeFile(path, JSON.stringify({ ...next, codemodeOnly: ["one/model"] }));
  await saveCodemodeOnly(path, "two/model", true);
  assert.deepEqual(await saved(), { ...next, codemodeOnly: ["one/model", "two/model"] });
});

for (const name of ["AGENTS.md", "AGENTS.override.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"])
test("preset instruction choices control projection and injection without replacing project files: " + name, async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-instructions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const folder of ["model-rules", "model-agents"]) await mkdir(join(dir, folder));
  await writeFile(join(dir, "model-rules", "model.md"), "- Automatic");
  await writeFile(join(dir, "model-rules", "other.md"), "- Manual");
  await writeFile(join(dir, "model-agents", "model.md"), "Auto global");
  await writeFile(join(dir, "model-agents", "other.md"), "Manual global");
  const global = { path: join(dir, name), content: "Original" };
  const local = { path: join(dir, "project", name), content: "Local" };
  const prompt = "<tools>\n</tools>\n\n<rules>\n- Base\n</rules>\n\n<docs>\n</docs>\n\n" +
    [global, local].map(f => '<project_instructions path="' + f.path + '">\n' + f.content + '\n</project_instructions>').join("\n\n");
  const options = () => ({ cwd: dir, contextFiles: structuredClone([global, local]), promptGuidelines: [] });
  let choice = "";
  const ctx = { model: { provider: "one", id: "model" }, getSystemPrompt: () => prompt, getSystemPromptOptions: options,
    sessionManager: SessionManager.inMemory(dir), ui: { select: async () => choice, setStatus() {} } } as unknown as ExtensionCommandContext;
  const draft = preset();
  let inject!: (event: any, ctx: ExtensionCommandContext) => Promise<void>;
  modelRules({ on: (_: string, handler: typeof inject) => { inject = handler; } } as unknown as ExtensionAPI, dir, () => draft);
  const panel = async () => (await modelPanel(ctx, dir, draft)).items;
  choice = "None";
  await (await panel()).find(row => row.id === "mode")!.enter!();
  await (await panel()).find(row => row.label.includes("other.md"))!.space!();
  choice = "other.md";
  const row = (await panel()).find(row => row.id === "global")!;
  assert.equal(row.label, "Global " + name);
  await row.enter!();
  // Lifecycle events expose only rendered text.
  const rendered = { ...ctx, getSystemPromptOptions: undefined } as unknown as ExtensionCommandContext;
  for (const [mode, expected] of [["other.md", "Manual global"], ["original", "Original"], ["off", ""], ["auto", "Auto global"]]) {
    draft.agents = mode;
    const actual = options();
    await inject({ systemPromptOptions: actual }, ctx);
    assert.deepEqual(actual.promptGuidelines, ["Manual"]);
    assert.deepEqual(actual.contextFiles, expected ? [{ ...global, content: expected }, local] : [local]);
    const preview = provisionalPrompt(ctx, dir, await currentProfile(ctx, dir, draft));
    const profile = await currentProfile(rendered, dir, draft);
    assert.equal(provisionalPrompt(rendered, dir, profile), preview);
    assert.equal(replacementSource(dir, profile, branches([{ role: "system", content: preview }]))?.original,
      profile.replacement && global.path);
    assert.match(preview, /- Manual/);
    assert.match(preview, /Local/);
    if (expected) assert.ok(preview.includes(expected));
    else assert.ok(!preview.includes(global.path));
  }
  // Without a loaded global file, a project file quoting one stays intact.
  const unloaded = { ...ctx, getSystemPromptOptions: () => ({ ...options(), contextFiles: [local] }) } as unknown as ExtensionCommandContext;
  assert.ok(provisionalPrompt(unloaded, dir, await currentProfile(unloaded, dir, { ...draft, agents: "off" })).includes(global.path));
  draft.rules = [];
  assert.deepEqual((await currentProfile(ctx, dir, draft)).bullets, []);
  draft.rules = ["missing.md"];
  assert.match((await currentProfile(ctx, dir, draft)).rulesError!, /missing.md/);
});

test("invalid matching rules preserve automatic and explicit file choices through save and repair", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-rule-files-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const rules = join(dir, "model-rules");
  await mkdir(rules);
  await writeFile(join(rules, "*.md"), "- Common");
  await writeFile(join(rules, "one__model.md"), "Invalid");
  await writeFile(join(rules, "other.md"), "- Extra");

  const warnings: string[] = [];
  const ctx = { model: { provider: "one", id: "model" }, hasUI: true, getSystemPromptOptions: () => ({}),
    sessionManager: SessionManager.inMemory(dir), ui: { select: async () => "Select files", setStatus() {}, notify: (message: string) => warnings.push(message) } } as unknown as ExtensionCommandContext;
  const draft = preset();
  const panel = await modelPanel(ctx, dir, draft);
  assert.match(panel.note!, /Rule files not applied: one__model\.md:1/);
  assert.equal(panel.items.find(row => row.id === "file:*.md")?.value, "on");
  await panel.items.find(row => row.id === "mode")!.enter!();
  assert.deepEqual(draft.rules, ["*.md", "one__model.md"]);

  draft.rules = "auto";
  await (await modelPanel(ctx, dir, draft)).items.find(row => row.id === "file:other.md")!.space!();
  const files = ["*.md", "one__model.md", "other.md"];
  assert.deepEqual(draft.rules, files);
  await (await modelPanel(ctx, dir, draft)).items.find(row => row.id === "mode")!.enter!();
  assert.deepEqual(draft.rules, files);
  await savePreferences(path, [], undefined, { previous: [], next: [draft] });
  const [saved] = (await loadPreferences(path)).presets!;
  assert.ok("agents" in saved);
  assert.deepEqual(saved.rules, files);
  assert.match((await modelPanel(ctx, dir, saved)).note!, /one__model\.md:1/);

  let inject!: (event: any, ctx: ExtensionCommandContext) => Promise<void>;
  modelRules({ on: (_: string, handler: typeof inject) => { inject = handler; } } as unknown as ExtensionAPI, dir, () => saved);
  const options = { promptGuidelines: [] };
  await inject({ systemPromptOptions: options }, ctx);
  assert.deepEqual(options.promptGuidelines, []);
  assert.match(warnings[0], /Rule files not applied: one__model\.md:1/);
  await writeFile(join(rules, "one__model.md"), "- Repaired");
  assert.equal((await modelPanel(ctx, dir, saved)).note, undefined);
  await inject({ systemPromptOptions: options }, ctx);
  assert.deepEqual(options.promptGuidelines, ["Common", "Extra", "Repaired"]);
  assert.equal(warnings.length, 1);
});

test("bundled rules compose with file choices and custom prompts without a global file", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-library-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "model-rules"));
  const text = "Challenge assumptions against evidence, including your own.";
  await writeFile(join(dir, "model-rules/model.md"), "- From file\n- " + text);
  const draft = { ...preset(), bundledRules: ["reasoning/challenge-assumptions", "environment/isolated-ui-sessions"] };
  const options = { customPrompt: "Base", sections: {}, promptGuidelines: [] };
  const ctx = { model: { provider: "other", id: "model" }, getSystemPrompt: () => "Base", ui: { setStatus() {} },
    sessionManager: SessionManager.inMemory(dir), getSystemPromptOptions: () => options } as unknown as ExtensionCommandContext;
  const expected = "- From file\n- " + text + "\n- Use isolated sessions for UI testing.";
  const p = await currentProfile(ctx, dir, draft);
  assert.equal(provisionalPrompt(ctx, dir, p), "Base\n\n<model_rules>\n" + expected + "\n</model_rules>");
  let inject!: (event: any, ctx: ExtensionCommandContext) => Promise<void>;
  modelRules({ on: (_: string, handler: typeof inject) => { inject = handler; } } as unknown as ExtensionAPI, dir, () => draft);
  await inject({ systemPromptOptions: options }, ctx);
  assert.deepEqual(options.sections, { model_rules: expected });
  draft.rules = [];
  assert.deepEqual((await currentProfile(ctx, dir, draft)).bullets, [text, "Use isolated sessions for UI testing."]);
  draft.rules = ["missing.md"];
  const missing = await currentProfile(ctx, dir, draft);
  assert.match(missing.rulesError!, /missing.md/);
  assert.deepEqual(missing.bullets, [text, "Use isolated sessions for UI testing."]);
});

test("bundled rules keep legacy choices and remember Off separately from New across saves", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-rule-status-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const ctx = { getSystemPromptOptions: () => ({}) } as unknown as ExtensionCommandContext;
  const rules = async (p: Preset) => (await modelPanel(ctx, dir, p)).items.find(row => row.id === "group:development")!.children!;
  const statuses = async (p: Preset) => (await rules(p)).slice(0, 2).map(rule => rule.value);
  const legacy = { ...preset(), bundledRules: ["development/smallest-correct-change"] };
  const draft = { ...preset(), name: "Fresh", models: [], knownBundledRules: [] };
  assert.deepEqual(await statuses(legacy), ["Full", "off"]);
  assert.deepEqual(await statuses(draft), ["new", "new"]);
  assert.deepEqual((await currentProfile(ctx, dir, draft)).bullets, []);
  await (await rules(draft))[0].space!();
  assert.deepEqual(await statuses(draft), ["off", "new"]);
  assert.deepEqual((await currentProfile(ctx, dir, draft)).bullets, []);
  await savePreferences(path, [], undefined, { previous: [], next: [legacy, draft] });
  const [original, saved] = (await loadPreferences(path)).presets!;
  assert.ok("agents" in original && "agents" in saved);
  assert.deepEqual(await statuses(original), ["Full", "off"]);
  assert.deepEqual(await statuses(saved), ["off", "new"]);
  assert.deepEqual((await currentProfile(ctx, dir, saved)).bullets, []);
  await (await rules(saved))[0].space!();
  assert.deepEqual(await statuses(saved), ["Full", "new"]);
});

test("bundled variants use stable IDs and reject incomplete or conflicting choices", () => {
  const wrapped = "- **Review**: Get an independent\n  review. <!-- id:review confirm -->";
  assert.deepEqual(parseBundledRules(wrapped, "test", "test.md"), [{
    id: "test/review", label: "Review", choices: [{ id: "test/review", text: "Get an independent review.", confirm: true }],
  }]);
  const bare = wrapped + "\n-\n  **Second**: Keep this. <!-- id:second -->";
  assert.deepEqual(parseBundledRules(bare, "test", "test.md").map(r => r.id), ["test/review", "test/second"]);
  const header = "- **Style**: <!-- id:style -->";
  const first = "  1. **Short**: Be brief. <!-- id:brief -->";
  const second = "  2. **Long**: Explain fully. <!-- id:full -->";
  const parse = (...lines: string[]) => parseBundledRules([header, ...lines].join("\r\n"), "test", "test.md");
  assert.deepEqual(parse(first, second)[0].choices, [
    { id: "test/style/brief", label: "Short", text: "Be brief.", confirm: false },
    { id: "test/style/full", label: "Long", text: "Explain fully.", confirm: false },
  ]);
  const original = "  2. **Original**: Apply it. <!-- id:@rule confirm -->";
  assert.deepEqual(parse(first, original)[0].choices[1],
    { id: "test/style", label: "Original", text: "Apply it.", confirm: true });
  assert.throws(() => parse(original, original), /Duplicate variant/);
  assert.throws(() => parse(first), /Invalid variants/);
  assert.throws(() => parse(first, first), /Duplicate variant/);
  assert.throws(() => parse(first, "  2. Missing metadata"), /Invalid variant/);
  const never = "git/merge-prs/never", approval = "git/merge-prs/approval";
  for (const bundledRules of [["git/merge-prs"], ["git/merge-prs/unknown"], [never, approval], [approval, "git/merge-prs/automatic"],
    ["git/protect-the-default-branch", never], ["git/versioning", "git/versioning/suggest"]]) {
    assert.equal(validPresets([{ ...preset(), bundledRules }]), false);
  }
});

test("old branch protection and Minimal keep explicit approval; cycling Off leaves direct pushes prohibited", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-merge-policy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const ctx = { getSystemPromptOptions: () => ({}), ui: { select: async () => "Turn rule off" } } as unknown as ExtensionCommandContext;
  const old = { ...preset(), bundledRules: ["git/protect-the-default-branch"] };
  await savePreferences(path, [], undefined, { previous: [], next: [old] });
  const [draft] = (await loadPreferences(path)).presets!;
  assert.ok("agents" in draft);
  const direct = "Never push directly to the default branch.";
  const approval = "Never merge PRs unless explicitly approved by the user.";
  const combined = direct + " " + approval;
  assert.deepEqual((await currentProfile(ctx, dir, draft)).bullets, [combined]);
  const base = "<tools>\n</tools>\n\n<rules>\n- Other rule\n</rules>\n\n<docs>\n</docs>";
  for (const text of ["- " + combined + "\n", "<rules>\n- Other rule\n- " + combined + "\n</rules>"]) {
    const disabled = [{ source: "section:rules", text, count: 1, occurrence: 0 }];
    const cycling: Preset = { ...draft, disabled, knownBundledRules: [] };
    for (let i = 0; i < 3; i++) {
      const panel = await modelPanel(ctx, dir, cycling);
      const git = panel.items.find(row => row.id === "group:git")!;
      await git.children!.find(row => row.id === "rule:git/merge-prs")!.enter!();
      if (!i && text.startsWith("<rules>")) {
        // A second exclusion for the temporary Off section must not
        // invalidate the original full-section exclusion on restoration.
        disabled[0] = { ...disabled[0] }; // Restore and re-exclude the same exact section.
        disabled.push({ ...disabled[0], text: text.replace(combined, direct) });
        disabled.push({ ...disabled[0], text: "- " + direct + "\n", count: 2 });
        disabled.push({ ...disabled[0], text: "- " + direct + "\n" });
      }
    }
    assert.deepEqual(cycling.bundledRules, old.bundledRules);
    if (text.startsWith("<rules>")) disabled.pop(); // Undo the temporary standalone exclusion.
    const content = provisionalPrompt(ctx, dir, await currentProfile(ctx, dir, cycling), base);
    assert.equal(filterStartup([{ role: "system", content }], disabled)[0].content,
      base.replace("</rules>", "- " + combined + "\n</rules>").replace(text, ""));
  }
  const [{ preset: minimal }] = loadBundles(dir, []);
  const bullets = (await currentProfile(ctx, dir, minimal)).bullets;
  assert.ok(bullets.includes(direct) && bullets.includes(approval) && !bullets.includes("Never merge PRs."));
  const git = async () => (await modelPanel(ctx, dir, draft)).items.find(row => row.id === "group:git")!;
  const merge = async () => (await git()).children!.find(row => row.id === "rule:git/merge-prs")!;
  assert.equal((await merge()).value, "Explicit approval");
  const review = async () => (await git()).children!.find(row => row.id === "rule:git/independent-review")!;
  await (await review()).enter!();
  assert.ok((await currentProfile(ctx, dir, draft)).bullets.includes(combined));
  for (const value of ["Review loop", "Before push", "off"]) {
    await (await review()).enter!();
    assert.equal((await review()).value, value);
  }
  await (await merge()).enter!();
  assert.deepEqual((await currentProfile(ctx, dir, draft)).bullets, [direct]);
  draft.disabled.push({ source: "section:rules", text: "- " + direct + "\n", count: 1, occurrence: 0 });
  await savePreferences(path, [], undefined, { previous: [old], next: [draft] });
  const [saved] = (await loadPreferences(path)).presets!;
  assert.ok("agents" in saved);
  assert.deepEqual(saved.bundledRules, ["git/no-direct-push"]);
  assert.deepEqual((await currentProfile(ctx, dir, saved)).bullets, [direct]);
  // Both the current draft and the reloaded preset must honor the standalone exclusion.
  for (const p of [draft, saved]) {
    for (let i = 0; i < 2; i++) {
      const group = (await modelPanel(ctx, dir, p)).items.find(row => row.id === "group:git")!;
      await group.children!.find(row => row.id === "rule:git/merge-prs")!.enter!();
    }
    assert.deepEqual(p.bundledRules, ["git/no-direct-push", "git/merge-prs/approval"]);
    const content = provisionalPrompt(ctx, dir, await currentProfile(ctx, dir, p), base);
    const [filtered] = filterStartup([{ role: "system", content }], p.disabled);
    assert.ok(!filtered.content.includes(direct) && filtered.content.includes(approval));
  }
  await (await git()).space!();
  assert.equal((await merge()).value, "Explicit approval");
  const exported = portablePreset(draft, dir).preset;
  assert.deepEqual(expandPreset(exported, dir).bundledRules, draft.bundledRules);
});

test("excluding an identical personal bullet never converts split Git policies into a legacy selection", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-personal-git-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "model-rules"));
  const text = "- Never push directly to the default branch. Never merge PRs unless explicitly approved by the user.\n";
  await writeFile(join(dir, "model-rules/personal.md"), text);
  const draft = { ...preset(), rules: ["personal.md"], bundledRules: ["git/no-direct-push", "git/merge-prs/approval"],
    disabled: [{ source: "section:rules", text, count: 1, occurrence: 0 }] };
  const ctx = { getSystemPromptOptions: () => ({}) } as unknown as ExtensionCommandContext;
  const panel = await modelPanel(ctx, dir, draft);
  await panel.items.find(row => row.id === "group:git")!.children!.find(row => row.id === "rule:git/independent-review")!.enter!();
  assert.deepEqual(draft.bundledRules, ["git/independent-review/before-commit", "git/no-direct-push", "git/merge-prs/approval"]);
  const base = "<tools>\n</tools>\n\n<rules>\n- Base\n</rules>\n\n<docs>\n</docs>";
  const content = provisionalPrompt(ctx, dir, await currentProfile(ctx, dir, draft), base);
  const [filtered] = filterStartup([{ role: "system", content }], draft.disabled);
  assert.ok(!filtered.content.includes(text));
  assert.match(filtered.content, /- Never push directly to the default branch\.\n- Never merge PRs unless explicitly approved by the user\./);
});

test("saved toggle IDs select the current instructions and cycle through alternatives", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-old-toggles-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ctx = { getSystemPromptOptions: () => ({}) } as unknown as ExtensionCommandContext;
  for (const [id, label, original, alternative] of [
    ["development/draft-from-scratch", "From scratch", "Draft from scratch unless explicitly told to use existing drafts.", "reuse"],
    ["communication/decide-reversible-details", "Decide reversible details", "Decide reversible details yourself. Ask before changing scope or intended outcomes, taking destructive actions or causing external side effects unless explicitly authorized.", "ask"],
    ["git/separate-feature-worktrees", "Always", "Use separate feature worktrees at `/tmp/wt-<repo>-<task ID or random suffix>`.", "non-trivial"],
    ["git/independent-review", "Review loop", "Review loop: Run pi-review on committed changes, fix blocking findings, verify and commit fixes. Repeat only if required. Stop if blocked.", "before-push"],
  ]) {
    const draft = { ...preset(), bundledRules: [id] };
    const row = async () => (await modelPanel(ctx, dir, draft)).items
      .find(row => row.id === "group:" + id.split("/")[0])!.children!.find(row => row.id === "rule:" + id)!;
    assert.equal((await row()).value, label);
    assert.deepEqual((await currentProfile(ctx, dir, draft)).bullets, [original]);
    await (await row()).space!();
    if ((await row()).value === "off") await (await row()).enter!();
    assert.deepEqual(draft.bundledRules, [id + "/" + alternative]);
    const roundTrip = expandPreset(portablePreset(draft, dir).preset, dir);
    assert.deepEqual((await currentProfile(ctx, dir, roundTrip)).bullets, [(await row()).raw]);
  }
});

test("enabling Git uses conservative choices; only automatic variants require consent", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bundled-git-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const draft: Preset = { ...preset(), knownBundledRules: [] };
  let answer = "Cancel";
  const prompts: string[] = [];
  const ctx = { getSystemPromptOptions: () => ({}), ui: {
    select: async (prompt: string, choices: string[]) => {
      prompts.push(prompt);
      assert.deepEqual(choices, ["Cancel", "Enable automation", "Turn rule off"]);
      return answer;
    },
  } } as unknown as ExtensionCommandContext;
  const git = async () => (await modelPanel(ctx, dir, draft)).items.find(row => row.id === "group:git")!;
  const row = async (id: string) => (await git()).children!.find(rule => rule.id === "rule:git/" + id)!;
  for (const rule of (await git()).children!) await rule.enter!();
  assert.ok((await git()).children!.every(rule => rule.value === "off"));
  await (await git()).space!();
  assert.equal((await git()).value, "9/9");
  assert.deepEqual((await git()).children!.map(rule => rule.value), [
    "Always", "Before commit", "Explicit approval", "Explicit approval", "on", "on", "Never", "on", "Suggest bump",
  ]);
  assert.equal(prompts.length, 0);
  await (await row("versioning")).enter!();
  assert.equal((await row("versioning")).value, "Ask before bumping");
  assert.equal(prompts.length, 0);
  await (await row("merge-prs")).enter!();
  assert.equal((await row("merge-prs")).value, "Explicit approval");
  for (const [id, match] of [
    ["automatic-local-merge", /After review loop, merge into main/],
    ["automatic-push-and-pr", /After review loop, push/],
    ["merge-prs", /Automatically merge.*independent review.*required CI/],
    ["versioning", /Bump versions when needed/],
  ] as const) {
    const before = structuredClone(draft);
    answer = "Cancel";
    await (await row(id)).enter!();
    assert.deepEqual(draft, before);
    assert.match(prompts.at(-1)!, match);
    answer = "Enable automation";
    await (await row(id)).space!();
    assert.ok(draft.bundledRules!.includes("git/" + id + (id === "merge-prs" ? "/automatic" : "")));
    assert.match((await row(id)).value!, /^Automatic/);
  }
  assert.equal(prompts.length, 8);
  await (await row("merge-prs")).enter!();
  await (await git()).space!();
  assert.equal((await row("merge-prs")).value, "Never");
  assert.equal((await row("automatic-push-and-pr")).value, "Automatic after review");
  await (await git()).space!();
  assert.equal(draft.bundledRules, undefined);
  assert.ok((await git()).children!.every(rule => rule.value === "off"));
  assert.equal(prompts.length, 8);
  answer = "Turn rule off";
  await (await row("automatic-push-and-pr")).enter!();
  assert.equal((await row("automatic-push-and-pr")).value, "Explicit approval");
  await (await row("automatic-push-and-pr")).enter!();
  assert.equal(draft.bundledRules, undefined);
  assert.equal(prompts.length, 9);
});

// Saved presets reference these instructions by ID. Treat changes to their
// policies as intentional updates: review the text and document deviations in docs/instructions.md.
test("bundled global profiles match the reviewed policy snapshots", async () => {
  for (const [file, blob] of [
    ["delegation.md", "fd7c82024dc00b3f994988314bbd573dc1dc72d4"],
    ["gpt-6.3-astra.md", "2d714d6573a76d7dc3309e2240e55778f77bf339"],
  ]) {
    const content = (await readFile(new URL("../instructions/global/" + file, import.meta.url), "utf8")).replaceAll("\r\n", "\n");
    const header = "blob " + Buffer.byteLength(content) + "\0";
    assert.equal(createHash("sha1").update(header).update(content).digest("hex"), blob, file);
  }
});

test("bundled global profiles are explicit, previewable and independent of same-named user files", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-profiles-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const global = { path: join(dir, "AGENTS.md"), content: "Original" };
  const project = { path: join(dir, "project", "AGENTS.md"), content: "Project" };
  const prompt = '<project_instructions path="' + global.path + '">\nOriginal\n</project_instructions>';
  const settings = join(dir, "context-settings.json");
  let choice = "", confirm = false, loaded = true;
  const options = () => ({ cwd: dir, contextFiles: structuredClone(loaded ? [global, project] : [project]), promptGuidelines: [] });
  const ctx = { model: { provider: "test", id: "gpt-6.3-astra" }, getSystemPrompt: () => loaded ? prompt : "",
    getSystemPromptOptions: options, ui: {
      select: async (_: string, choices: string[]) => { assert.ok(choices.includes(choice)); return choice; },
      confirm: async () => confirm, setStatus() {},
    }, sessionManager: SessionManager.inMemory(dir) } as unknown as ExtensionCommandContext;
  const draft = preset();
  const row = async () => (await modelPanel(ctx, dir, draft)).items.find(item => item.id === "global")!;
  assert.equal((await currentProfile(ctx, dir, draft)).replacement, undefined);
  choice = "Bundled · GPT-6.3 Astra";
  await (await row()).enter!();
  assert.equal(draft.agents, "auto");
  confirm = true;
  const folder = join(dir, "model-agents");
  await mkdir(folder);
  await writeFile(join(folder, "gpt-6.3-astra.md"), "User version");
  assert.equal((await currentProfile(ctx, dir)).replacement, undefined);
  assert.equal((await currentProfile(ctx, dir, draft)).replacement?.content, "User version");
  let inject!: (event: any, ctx: ExtensionCommandContext) => Promise<void>;
  modelRules({ on: (_: string, handler: typeof inject) => { inject = handler; } } as unknown as ExtensionAPI, dir, () => draft);
  for (const [label, file] of [["GPT-6.3 Astra", "gpt-6.3-astra.md"], ["Delegation only", "delegation.md"]]) {
    choice = "Bundled · " + label;
    await (await row()).enter!();
    const content = await readFile(new URL("../instructions/global/" + file, import.meta.url), "utf8");
    const profile = await currentProfile(ctx, dir, draft);
    if (file === "gpt-6.3-astra.md") {
      const policy = "Never push directly to the default branch. Never merge PRs unless explicitly approved by the user.";
      assert.ok(profile.replacement?.content.includes(policy));
      const [questions] = bundledTexts(["communication/number-questions"]);
      assert.match(questions, /Whenever you offer a choice, recommend one option with `Suggested: <answer>`/);
      assert.ok(profile.replacement?.content.includes(questions));
    }
    const projected = provisionalPrompt(ctx, dir, profile);
    assert.equal(projected, prompt.replace("Original", () => content));
    const source = replacementSource(dir, profile, branches([{ role: "system", content: projected }]));
    assert.equal(source?.path, (await row()).source);
    assert.notEqual(source?.path, join(folder, file));
    const actual = options();
    await inject({ systemPromptOptions: actual }, ctx);
    assert.deepEqual(actual.contextFiles, [{ ...global, content }, project]);
    const previous = (await loadPreferences(settings)).presets ?? [];
    await savePreferences(settings, [], undefined, { previous, next: [draft] });
    assert.deepEqual((await loadPreferences(settings)).presets, [draft]);
    loaded = false;
    assert.equal((await row()).raw, content);
    assert.equal((await currentProfile(ctx, dir, draft)).replacement, undefined);
    const withoutGlobal = options();
    await inject({ systemPromptOptions: withoutGlobal }, ctx);
    assert.deepEqual(withoutGlobal.contextFiles, [project]);
    loaded = true;
  }
  choice = "gpt-6.3-astra.md";
  await (await row()).enter!();
  assert.equal((await row()).raw, "User version");
});

test("allowlist editor snapshots enabled entries, handles stale paths, and converts back", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-policy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const extensions = join(dir, "extensions");
  await mkdir(extensions);
  const on = join(extensions, "on.ts"), off = join(extensions, "off.ts"), skipped = join(extensions, "skip.ts");
  for (const path of [on, off, skipped]) await writeFile(path, "export default () => {};");
  const settings = JSON.stringify({ extensions: ["-extensions/off.ts", "-builtin:mcp"] });
  await writeFile(join(dir, "settings.json"), settings);
  const pi = { getActiveTools: () => [], getAllTools: () => [], getCommands: () => [] } as unknown as ExtensionAPI;
  let confirm = false;
  const ctx = { cwd: dir, ui: { select: async (_: string, choices: string[]) => choices[Number(confirm)] } } as ExtensionCommandContext;
  const draft = { ...preset(), disabledExtensions: [skipped] };
  const panel = () => extensionsPanel(pi, ctx, dir, new Set(), draft);
  const row = async (path: string) => (await panel()).items.find(item => item.source === path)!;
  await (await panel()).actions!();
  assert.equal(draft.allowedExtensions, undefined);
  confirm = true;
  await (await panel()).actions!();
  assert.deepEqual(draft.disabledExtensions, []);
  assert.deepEqual(draft.allowedExtensions, [on, "builtin:llama.cpp", "builtin:codemode", "builtin:tool-search"]);
  assert.equal((await row(off)).space, undefined);
  assert.equal((await row("builtin:mcp")).space, undefined);
  await (await row("builtin:codemode")).space!();
  assert.equal((await row("builtin:codemode")).value, "off");
  await (await row(skipped)).space!();
  await rm(on);
  const stale = await row(on);
  assert.equal(stale.value, "unavailable");
  await stale.space!();
  assert.ok(!(await row(on)));
  const fresh = join(extensions, "fresh.ts");
  await writeFile(fresh, "export default () => {};");
  assert.equal((await row(fresh)).value, "off");
  await (await panel()).actions!();
  assert.equal(draft.allowedExtensions, undefined);
  assert.deepEqual(draft.disabledExtensions, [fresh]);
  assert.equal(await readFile(join(dir, "settings.json"), "utf8"), settings);
});

test("allowlisted built-ins survive project overrides only when enabled in both scopes", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-project-builtins-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const agentDir = join(cwd, "agent"), project = join(cwd, ".pi");
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await mkdir(join(project, "extensions"), { recursive: true });
  const self = join(agentDir, "extensions", "context.ts");
  const local = join(project, "extensions", "local.ts");
  await writeFile(self, 'export default pi => pi.registerCommand("pi-context", { handler() {} });');
  await writeFile(local, 'export default pi => pi.registerCommand("project", { handler() {} });');
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ extensions: ["-builtin:mcp"] }));
  await writeFile(join(project, "settings.json"), JSON.stringify({
    extensions: ["+builtin:codemode", "+builtin:mcp", "-builtin:tool-search"],
  }));
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: true }),
    extensionFactories: ["codemode", "mcp", "tool-search"].map(name => ({ name, builtin: true, factory: () => {} })) });
  const paths = () => loader.getExtensions().extensions.map(e => e.path).sort();
  await loader.reload();
  assert.deepEqual(paths(), [self, local, "builtin:codemode", "builtin:mcp"].sort());
  const pi = { getActiveTools: () => [], getAllTools: () => [], getCommands: () =>
    [{ source: "extension", name: "pi-context", sourceInfo: { path: self } }] } as unknown as ExtensionAPI;
  const ctx = { cwd, reload: async () => { await loader.reload(); } } as ExtensionCommandContext;
  const draft = { ...preset(), allowedExtensions: ["builtin:codemode", "builtin:mcp", "builtin:tool-search", local] };
  await reloadExtensions(ctx, pi, draft, currentLoadout(), agentDir);
  assert.deepEqual(paths(), [self, "builtin:codemode"].sort());

  // Bad settings must not strand Pi after it shuts down the current runtime.
  await writeFile(join(agentDir, "settings.json"), "{");
  let started = false;
  ctx.reload = async () => { started = true; await loader.reload(); };
  await assert.rejects(reloadExtensions(ctx, pi, draft, currentLoadout(), agentDir));
  assert.equal(started, false);
});

test("codemode settings follow an extension that re-registers Pi's codemode", async () => {
  let registered: any;
  createCodemodeExtension()({ registerTool: (tool: unknown) => { registered = tool; }, on() {} } as any);
  const at = (path: string, description = registered.description) =>
    ({ ...registered, description, sourceInfo: { path } }) as ToolInfo;
  const replacement = at("/ext/codemode.ts"), other = at("/ext/other.ts", "Runs code");
  const entries = [{ name: "codemode", source: "builtin:codemode", text: "Short" }];
  assert.equal(isPiCodemode(replacement), true);
  assert.equal(descriptionFor(replacement, entries), "Short");
  assert.equal(isPiCodemode(other), false);
  assert.equal(descriptionFor(other, entries), undefined);
  // Edits saved under the extension's own path win over inherited text until replaced.
  const saved = { name: "codemode", source: "/ext/codemode.ts", text: "Saved" };
  assert.equal(descriptionFor(replacement, [...entries, saved]), "Saved");
  const draft = { ...preset(), descriptions: [...entries, saved] };
  setDescription(draft, replacement, "Edited");
  assert.equal(draft.descriptions.length, 1);
  assert.equal(descriptionFor(at("builtin:codemode"), draft.descriptions!), "Edited");
});

test("description edits and resets follow a stable installation across filtered and normal sessions", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-description-link-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const alias = join(dir, "alias.ts"), entry = join(dir, "installed.ts");
  await writeFile(entry, "");
  await symlink(entry, alias);
  const tool = (path: string) => ({ name: "lookup", sourceInfo: { path } }) as ToolInfo;
  const filtered = tool(await realpath(alias)), normal = tool(alias), draft = preset();
  setDescription(draft, filtered, "First");
  assert.equal(descriptionFor(normal, draft.descriptions!), "First");
  setDescription(draft, normal, "Second");
  assert.equal(draft.descriptions?.length, 1);
  assert.equal(descriptionFor(filtered, draft.descriptions!), "Second");
  setDescription(draft, filtered, "Third");
  setDescription(draft, normal);
  assert.equal(draft.descriptions, undefined);
});

test("reload projects the enabled replacement or the restored core declaration exactly once", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-replacement-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const extensions = join(dir, "extensions");
  await mkdir(extensions);
  await writeFile(join(extensions, "self.ts"), 'export default pi => pi.registerCommand("pi-context", { handler() {} });');
  const path = join(extensions, "replacement.ts");
  await writeFile(path, `export default pi => pi.registerTool({
    name: "read", label: "Read", description: "Replacement", parameters: { type: "object", properties: { key: { type: "string" } } },
    execute: async () => ({ content: [], details: {} })
  });`);
  const settingsManager = SettingsManager.inMemory(), events = createEventBus();
  const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, eventBus: events });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "models-store.json") });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader, modelRuntime, settingsManager,
    sessionManager: SessionManager.inMemory(dir), tools: ["read"] });
  t.after(() => session.dispose());
  await session.bindExtensions({});
  const read = () => session.getAllTools().find(t => t.name === "read")!;
  const replacement = read();
  assert.equal(replacement.sourceInfo.path, path);
  const descriptions = [{ name: "read", source: path, text: "Custom" }, { name: "read", source: "builtin:read", text: "Core" }];
  const enabled = { ...preset(), allowedExtensions: [path], descriptions };
  const disabled = { ...preset(), disabledExtensions: [path], descriptions };
  let selected: string[] = [];
  events.on("system-prompt:preview-v1", data => { selected = (data as { selectedTools: string[] }).selectedTools; });
  let loadout = currentLoadout();
  let builtin: typeof replacement;
  for (const target of [disabled, disabled, enabled, undefined, disabled, undefined]) {
    const ctx = session.extensionRunner.createCommandContext();
    ctx.reload = async () => { await session.reload(); loadout = currentLoadout(); };
    await reloadExtensions(ctx, resourceLoader.getExtensions().runtime, target, loadout, dir);
    if (target === disabled) builtin = read();
    assert.equal(read().sourceInfo.path, target === disabled ? "builtin:read" : path);
    const fresh = session.extensionRunner.createCommandContext();
    const pi = { ...resourceLoader.getExtensions().runtime, events };
    for (const draft of [undefined, enabled, disabled]) {
      const expected = draft === disabled ? builtin! : replacement;
      const { name, description, parameters } = expected;
      const { messages, tools } = projectedStartup(pi, fresh, dir, await currentProfile(fresh, dir, draft), draft, loadout);
      assert.deepEqual(selected, ["read"]);
      assert.deepEqual(tools.map(t => t.sourceInfo.path), [expected.sourceInfo.path]);
      assert.deepEqual(messages[0].toolsAdded, [{ name, description, parameters }]);
      const roots = branches(messages, declarationOverride(tools, draft));
      const cost = startupCosts(roots, tools, [], dir);
      const text = draft === disabled ? "Core" : draft ? "Custom" : description;
      assert.equal(cost.declarations, JSON.stringify({ name, description: text, parameters }).length);
      assert.equal(cost.overridden.get(name), draft && expected.sourceInfo.path);
    }
  }

  session.setActiveToolsByName([]);
  const ctx = session.extensionRunner.createCommandContext();
  const pi = { ...resourceLoader.getExtensions().runtime, events };
  const { tools, messages } = projectedStartup(pi, ctx, dir, await currentProfile(ctx, dir), undefined, loadout);
  assert.deepEqual(selected, []);
  assert.deepEqual(tools, []);
  assert.deepEqual(messages[0].toolsAdded, []);
});

test("preset reload excludes whole factories, keeps other loaders unchanged, and restores after failure", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-reload-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agentDir = join(dir, "agent");
  const extensions = join(agentDir, "extensions");
  await mkdir(extensions, { recursive: true });
  const self = join(extensions, "self.ts");
  const probe = join(extensions, "probe.ts");
  for (const [path, name] of [[self, "pi-context"], [probe, "probe"]]) {
    await writeFile(path, 'export default pi => { pi.registerCommand("' + name + '", {handler() {}}); pi.on("session_start", () => {}); }');
  }
  const create = () => new DefaultResourceLoader({ cwd: dir, agentDir, settingsManager: SettingsManager.inMemory({}) });
  const loader = create(), other = create();
  const hasProbe = (l: DefaultResourceLoader) => l.getExtensions().extensions.some(e => e.commands.has("probe") && e.handlers.has("session_start"));
  const pi = { getActiveTools: () => [], getAllTools: () => [], getCommands: () =>
    [{ source: "extension", name: "pi-context", sourceInfo: { path: self } }] } as unknown as ExtensionAPI;
  await loader.reload();
  assert.ok(hasProbe(loader));
  const original = DefaultResourceLoader.prototype.reload;
  const missing = join(extensions, "removed.ts");
  const ctx = { cwd: dir, reload: async () => {
    await loader.reload();
    assert.deepEqual(currentLoadout().disabled, [probe]);
    assert.deepEqual(currentLoadout().unavailable, [missing]);
    assert.ok(!hasProbe(loader));
    assert.ok(loader.getExtensions().extensions.some(e => e.commands.has("pi-context")));
  } } as ExtensionCommandContext;
  const draft = { ...preset(), disabledExtensions: [probe, missing] };
  const panel = await extensionsPanel(pi, ctx, agentDir, new Set(), draft);
  await panel.items.find(row => row.source === missing)!.space!();
  assert.deepEqual(draft.disabledExtensions, [probe]);
  const reload = reloadExtensions(ctx, pi, { ...preset(), disabledExtensions: [self, probe, missing] }, currentLoadout(), agentDir);
  await Promise.all([reload, other.reload()]);
  assert.ok(hasProbe(other));
  assert.equal(DefaultResourceLoader.prototype.reload, original);
  assert.deepEqual(currentLoadout().disabled, []);
  await loader.reload();
  assert.ok(hasProbe(loader));
  const empty = { ...preset(), allowedExtensions: [] };
  ctx.reload = async () => {
    await loader.reload();
    assert.deepEqual(currentLoadout().allowed, []);
    assert.ok(!hasProbe(loader));
    assert.ok(loader.getExtensions().extensions.some(e => e.commands.has("pi-context")));
  };
  await reloadExtensions(ctx, pi, empty, currentLoadout(), agentDir);
  ctx.reload = async () => {
    await loader.reload();
    assert.ok(hasProbe(loader));
    assert.deepEqual(currentLoadout().allowed, [probe]);
  };
  await reloadExtensions(ctx, pi, { ...empty, allowedExtensions: [probe] }, currentLoadout(), agentDir);
  ctx.reload = async () => { throw new Error("failed"); };
  await assert.rejects(reloadExtensions(ctx, pi, draft, currentLoadout(), agentDir), /failed/);
  assert.equal(DefaultResourceLoader.prototype.reload, original);
});
