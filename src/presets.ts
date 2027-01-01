import { isDeepStrictEqual } from "node:util";
import { type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { bundlePurposes, globalProfile, instructionLibrary, selectedRules } from "./instructions.ts";
import { localPresets, presetNames, type Catalog } from "./catalog.ts";
import { exportPreset, uniqueName } from "./bundles.ts";
import { automation, customize, editedLink, linkedSettings, overrideLabel, resolveLink } from "./links.ts";
import { startupDelta, type startupControls } from "./controls.ts";
import { compactAtItem } from "./compact-at.ts";
import { chooseModel } from "./model-picker.ts";
import { modelKey } from "./projection.ts";
import { firstRequestUsage } from "./live.ts";
import { compactAtValue, defaultPreset, launchToolNames, validLaunchTools, validName, type Preset } from "./preferences.ts";
import { confirmAction, isUtility, tokens, type Item, type Navigation, type Panel } from "./preview.ts";
import { reloadExtensions, selfPaths } from "./reload.ts";
import { globalExtensionPlan, hasExtensionUndo } from "./global-extensions.ts";
import { extensionName } from "./tree.ts";
import { terminalSafe } from "./capture.ts";
import { ask } from "./ask.ts";

type Controls = ReturnType<typeof startupControls>;

const launchToolsValue = (p: Preset) => p.launchTools?.join(", ") || "Pi defaults";
/** "3 models: a, b, c", without providers. */
function usedBy(p: Preset) {
  const names = p.models.map(key => terminalSafe(key.slice(key.indexOf("/") + 1)));
  return `${names.length} model${names.length === 1 ? "" : "s"}: ` + names.slice(0, 3).join(", ") + (names.length > 3 ? ` and ${names.length - 3} more` : "");
}
const launchToolsScope = "Applies only to pi-context launches, not this session. Estimates here use these tools.";

function compactParametersItem(p: Preset): Item {
  return {
    id: "compact-parameters", section: ["Tools"], label: "Compact tool parameters",
    value: p.compactParameters ? "On" : "Off", source: "Built-in Pi tools",
    raw: "Shorten stock read, bash, edit and write parameter descriptions. Validation and execution are unchanged.",
    enterLabel: "toggle", enter: () => {
      if (p.compactParameters) delete p.compactParameters; else p.compactParameters = true;
    },
  };
}

function launchToolsItem(ctx: ExtensionCommandContext, p: Preset): Item {
  const value = launchToolsValue(p);
  return {
    id: "launch-tools", section: ["Launcher"], label: "Launch tools", value, source: "pi-context launcher",
    hint: launchToolsScope, raw: `Launch tools: ${value}\n${launchToolsScope}`, enterLabel: "edit launch tools",
    enter: async () => {
      const names = launchToolNames.join(", ");
      await ask(ctx, "Launch tools", `${launchToolsScope}\nSeparate tools with commas: ${names}. Clear the field for Pi defaults.`,
        p.launchTools?.join(", ") ?? "", input => {
          if (!input) { delete p.launchTools; return; }
          const tools = input.split(",").map(tool => tool.trim());
          if (!validLaunchTools(tools)) throw new Error(`Enter distinct tool names from: ${names}.`);
          p.launchTools = tools;
        });
    },
  };
}

function bundleDetails(p: Preset) {
  const lines = [`Global AGENTS.md: ${p.agents}.`, `Launch tools: ${launchToolsValue(p)}.`];
  if (p.launchExtensions === "providers") lines.push("Worker launches: pi-context and provider only. Use --provider-extension for custom providers.");
  return lines;
}

async function confirmBundle(ctx: ExtensionCommandContext, p: Preset, action: "Customize" | "Duplicate") {
  const question = action === "Customize" ? `Customize ${p.name}? Untouched settings follow package updates.`
    : `Duplicate ${p.name} as an independent copy?`;
  return confirmAction(ctx, [question, ...bundleDetails(p), ...automation(p).map(a => a.text)].join("\n"), action);
}

function bundle({ presets, bundles }: Catalog, id: string) {
  const base = presets.find(p => bundles.get(p.name) === id);
  if (!base) throw new Error("Missing bundled preset: " + id);
  return base;
}

/** Lines of the rules sections that the preset excludes in Startup, or keeps. */
function ruleLines(items: Item[], excluded: boolean): string[] {
  return items.flatMap(item => item.children?.length ? ruleLines(item.children, excluded)
    : /^section:(model_)?rules$/.test(item.source) && (item.state === "off") === excluded ? item.raw.split("\n") : []);
}

/** Marks the rules that are on but excluded in Startup, and returns a warning about them. */
function markUnsent(panel: Panel, startup: Item[]) {
  // Two rule files can hold the same rule. Excluding one copy still sends the other.
  const sent = new Set(ruleLines(startup, false));
  const excluded = new Set(ruleLines(startup, true).filter(line => !sent.has(line)));
  let count = 0;
  // A rule file joins several rules. Mark it only when none of them is sent.
  function mark(item: Item, rules: string[]) {
    if (!rules.every(rule => ("- " + rule).split("\n").every(line => excluded.has(line)))) return;
    item.unsent = true;
    item.hint = "On, but excluded in Startup. The model never sees it.";
    count += rules.length;
  }
  for (const item of panel.items) {
    if (item.id.startsWith("file:") && item.value === "on" && !item.unsent) mark(item, item.raw.split("\n"));
    for (const rule of item.children ?? []) if (rule.selectedChars) mark(rule, [rule.raw]);
    if (item.children?.some(rule => rule.unsent)) item.unsent = true;
  }
  const [are, them] = count === 1 ? ["rule is", "it"] : ["rules are", "them"];
  if (count) return `${count} ${are} on but not sent: excluded in Startup. Turn ${them} off, or restore Rules there and exclude lines.`;
}

/** Only rules that a later update adds are New. */
function knowAllRules(preset: Preset) {
  preset.knownBundledRules = [...new Set([...preset.knownBundledRules ?? [], ...instructionLibrary().rules.map(rule => rule.id)])];
  return preset;
}

function toolChanges(overridden: Map<string, string>) {
  const names = [...overridden.keys()];
  if (!names.length) return;
  return "Tool descriptions changed: " + names.slice(0, 5).join(", ") + (names.length > 5 ? ` and ${names.length - 5} more` : "") + ".";
}

function assignmentName(presets: Preset[], key: string) {
  return presets.find(p => p.models.includes(key))?.name ?? "Default";
}

function assigned(presets: Preset[], name: string, key: string) {
  return presets.map(p => ({ ...p, models: p.name === name ?
    [...new Set([...p.models, key])] : p.models.filter(m => m !== key) }));
}

async function pickAssignment(ctx: ExtensionCommandContext, key: string, catalog: Catalog) {
  const { presets } = catalog;
  const previous = assignmentName(presets, key);
  const choices = presetNames(localPresets(catalog));
  const name = await ctx.ui.select(`Assign preset to ${terminalSafe(key)}\nCurrent: ${terminalSafe(previous)}   ·   Create copies in /pi-context → Presets`,
    [previous, ...choices.filter(option => option !== previous)]);
  if (!name || name === previous) return;
  if (!choices.includes(name)) throw new Error("Unknown preset selection.");
  return assigned(presets, name, key);
}

function describeChange(before: Preset, after: Preset, label = "Preset") {
  const [old, next] = [before, after].map(p => selectedRules(p.bundledRules));
  const on = [...next.keys()].filter(id => !old.has(id)).length;
  const off = [...old.keys()].filter(id => !next.has(id)).length;
  const rules = (n: number) => `${n} rule${n === 1 ? "" : "s"} turned `;
  const exclusions = after.disabled.length - before.disabled.length;
  return label + " · " + (on ? rules(on) + "on" : off ? rules(off) + "off"
    : exclusions ? exclusions > 0 ? "excluded" : "restored" : "changed");
}

function findItem(items: Item[], id?: string): Item | undefined {
  for (const item of items) {
    const found = item.id === id ? item : findItem(item.children ?? [], id);
    if (found) return found;
  }
}

export function presetEditor(pi: ExtensionAPI, ctx: ExtensionCommandContext, controls: Controls, nav: Navigation, finish: () => void) {
  // The model can change while a dialog is open.
  const currentModel = () => modelKey(ctx.model);
  // model_select replaces the live catalog, not the revision this draft edits.
  let draftCatalog = controls.catalog;
  let draft = structuredClone(controls.active);
  function resetDraft(preset: Preset | undefined) {
    draftCatalog = controls.catalog;
    draft = structuredClone(preset);
  }
  if (!controls.pending() && draft) nav.selected.Presets = "preset:" + draft.name;
  const folds = new Set<string>();
  // Panels edit the draft in place. Replacing it (open, save, discard) starts a new history.
  let seen: { draft?: Preset; copy?: Preset } = {};
  let history: { draft: Preset; text: string }[] = [];
  let status: Panel["status"];
  function track(panel: Panel) {
    if (draft !== seen.draft) history = [];
    else if (draft && seen.copy && !isDeepStrictEqual(draft, seen.copy)) {
      const item = findItem(panel.items, nav.selected[nav.tab]);
      const text = describeChange(seen.copy, draft, item?.label);
      history.push({ draft: seen.copy, text });
      status = { id: item?.id, text: text + "." };
    }
    seen = { draft, copy: structuredClone(draft) };
  }
  function undo() {
    const last = history.pop();
    if (!last) return;
    draft = last.draft;
    seen = { draft, copy: structuredClone(draft) };
    status = { text: "Undone: " + last.text + "." };
  }
  async function reload() {
    finish();
    await reloadExtensions(ctx, pi, controls.active, controls.loadout, controls.agentDir);
  }
  // Ask once per set of changes. The Presets row stays as a reminder.
  let postponed: string | undefined;
  function reloadKey() {
    const { name, allowedExtensions, disabledExtensions } = controls.active ?? defaultPreset();
    return controls.pending() ? JSON.stringify([name, allowedExtensions, disabledExtensions]) : undefined;
  }
  async function offerReload() {
    const changes = controls.reloadChanges();
    const key = reloadKey();
    if (!changes || key === postponed) { postponed = key; return; }
    const names = (paths: string[]) => paths.slice(0, 5).map(path => terminalSafe(extensionName(path))).join(", ") +
      (paths.length > 5 ? ` and ${paths.length - 5} more` : "");
    const { active } = controls;
    const everywhere = "Reload and turn off for all models…";
    const again = changes.off.length > 1 ? "them" : changes.off.length ? "it" : active?.allowedExtensions && "the other extensions";
    // Allowlists and an earlier global change have no one-step global equivalent.
    const lasting = changes.off.length && active?.disabledExtensions.length && !hasExtensionUndo(ctx.cwd, controls.agentDir);
    const answer = await ctx.ui.select([`Reload to apply extension changes from ${active?.name ?? "Default"}?`,
      changes.off.length && "Newly excluded: " + names(changes.off), changes.on.length && "No longer excluded: " + names(changes.on),
      again && `Every new session loads ${again} again until you reload there.`,
      "Capture resets in this session. Your conversation stays."].filter(Boolean).join("\n"), ["Reload now", ...(lasting ? [everywhere] : []), "Later"]);
    const confirmed = answer === everywhere
      ? await disableGlobally(active!, "To undo: Presets → a → Restore previous extension settings") : answer === "Reload now";
    if (!confirmed) { postponed = key; return; }
    // A model switch while the prompt was open can select another preset.
    if (reloadKey() !== key) return offerReload();
    return reload();
  }
  const saved = (catalog = draftCatalog) => catalog.presets.find(p => p.name === draft?.name);
  const dirty = () => !!draft && !isDeepStrictEqual(draft, saved());
  // Reopening a refreshed row should pick up external edits unless we'd lose local ones.
  const resume = (catalog: Catalog, p?: Preset) => p?.name === draft?.name && (catalog === draftCatalog || dirty());
  const discard = async () => !dirty() || await confirmAction(ctx,
    `Discard changes to ${draft!.name}?\nThe saved settings will not change.`, "Discard changes", "Keep editing");
  const suggestName = (catalog: Catalog, source: Preset) => uniqueName(source.name.replace(/^Bundled · /, "").replace(/\s+\(\d+\)$/, ""),
    new Set(["default", ...catalog.presets.map(p => p.name.toLowerCase())]));
  async function askName(catalog: Catalog, title: string, source?: Preset, rule = "Choose a unique name other than Default.") {
    const suggestion = source && suggestName(catalog, source);
    const input = await ctx.ui.input([title, rule, suggestion && `Leave blank for ${suggestion}`].filter(Boolean).join("\n"));
    if (input === undefined) return;
    const name = input.trim() || suggestion;
    if (!validName(name) || catalog.presets.some(p => p.name.toLowerCase() === name.toLowerCase())) {
      throw new Error("Enter a unique name other than Default.");
    }
    return name;
  }
  async function edit(catalog: Catalog, preset?: Preset, copy?: "Customize" | "Duplicate") {
    const linked = copy === "Customize";
    // A linked draft is safe to start without a confirmation unless it enables automatic actions.
    const direct = linked && !!preset && !automation(preset).length;
    if (copy && preset && catalog.bundles.has(preset.name) && !direct && !await confirmBundle(ctx, preset, copy)) return;
    if (!copy && resume(catalog, preset)) { nav.tab = "Startup"; return; }
    const name = direct ? await askName(catalog, [`New preset from ${preset.name}`,
      "Follows package updates, except for settings you change.", ...bundleDetails(preset)].join("\n"), preset, "")
      : copy ? await askName(catalog, preset ? `${copy} ${preset.name} · ${linked ? "name your linked copy" : "assignments stay with the original"}`
      : "New preset · start from Default", preset) : undefined;
    if ((copy && !name) || !await discard()) return;
    if (name && linked && preset) draft = customize(preset, catalog.bundles.get(preset.name)!, name);
    else if (name) {
      draft = { ...structuredClone(preset ?? defaultPreset()), name, models: [] };
      delete draft.link;
    } else draft = structuredClone(preset);
    if (copy && draft) knowAllRules(draft);
    draftCatalog = catalog;
    if (copy) nav.selected.Presets = "save";
    folds.clear();
    nav.tab = "Startup";
    delete nav.selected.Startup;
  }
  async function save() {
    if (!draft) draftCatalog = controls.catalog; // Default has no draft until Save as.
    const previous = saved();
    const value = draft ?? knowAllRules(defaultPreset());
    const name = draft?.name ?? await askName(draftCatalog, "Save a named copy · Default stays unchanged");
    if (!name) return;
    const next = structuredClone({ ...value, name });
    if (next.link) next.link = editedLink(next, bundle(draftCatalog, next.link.bundle)).link;
    const { presets } = draftCatalog;
    const updated = previous ? presets.map(p => p === previous ? next : p) : [...presets, next];
    draftCatalog = await controls.commit(ctx, updated, draftCatalog);
    draft = structuredClone(next);
    nav.selected.Presets = "preset:" + name;
    if (previous) {
      // Stay where the change was made. The line below the list confirms the save.
      status = { id: nav.selected[nav.tab], text: `Saved ${name}.` + (next.models.length ? ` Applies to ${usedBy(next)}.` : "") };
      return offerReload();
    }
    nav.tab = "Presets";
    const offer = currentModel();
    ctx.ui.notify("Saved " + name + (offer ? "." : ". Assign it to a model or select it in a launcher."), "info");
    if (offer) await offerAssignment(name, offer);
    await offerReload();
  }
  async function offerAssignment(name: string, current: string) {
    const catalog = draftCatalog;
    if (!await confirmAction(ctx, `Assign ${name} to ${terminalSafe(current)}?\nCurrent: ${terminalSafe(assignmentName(catalog.presets, current))}\n` +
      "You can also do this later under Model assignments or select the preset in a launcher.", "Assign", "Not now")) return;
    draftCatalog = await controls.commit(ctx, assigned(catalog.presets, name, current), catalog);
    draft = structuredClone(saved());
    ctx.ui.notify(`Assigned ${name} to ${terminalSafe(current)}.`, "info");
  }
  async function assign(key: string, name?: string, catalog = controls.catalog) {
    if (dirty()) throw new Error("Save or discard the draft before assigning a preset.");
    // A model switch can refresh controls while the picker is open. Check
    // for concurrent edits against the same catalog the user saw.
    const next = name ? assigned(catalog.presets, name, key) : await pickAssignment(ctx, key, catalog);
    if (!next) return;
    await controls.commit(ctx, next, catalog);
    resetDraft(key === currentModel() ? controls.active : saved(controls.catalog));
    folds.clear();
    nav.selected.Presets = "preset:" + (controls.active?.name ?? "Default");
    if (name) ctx.ui.notify(`Assigned ${name} to ${terminalSafe(key)}.`, "info");
    await offerReload();
  }
  // One question replaces copy, name, save and assign. It lists the automatic actions the copy turns on.
  async function adopt(catalog: Catalog, template: Preset, key: string) {
    if (dirty()) throw new Error("Save or discard the draft before assigning a preset.");
    const name = suggestName(catalog, template);
    const actions = automation(template).map(a => "· " + a.text);
    const prompt = [`Use ${template.name} for ${terminalSafe(key)}?`, `Saves your own copy "${name}". It follows package updates.`,
      ...bundleDetails(template), ...actions.length ? ["The agent may then, without asking:", ...actions] : []].join("\n");
    if (!await confirmAction(ctx, prompt, "Use " + name)) return;
    const copy = knowAllRules(customize(template, catalog.bundles.get(template.name)!, name));
    await controls.commit(ctx, assigned([...catalog.presets, copy], name, key), catalog);
    resetDraft(controls.active);
    folds.clear();
    nav.selected.Presets = "preset:" + name;
    ctx.ui.notify(`Saved ${name} and assigned it to ${terminalSafe(key)}.`, "info");
    await offerReload();
  }
  const usable = (catalog: Catalog, name: string, current: string) => !!current && assignmentName(catalog.presets, current) !== name;
  // Bundled presets need a local copy before they can be assigned.
  function use(catalog: Catalog, name: string, current: string) {
    const template = catalog.bundles.has(name) && catalog.presets.find(p => p.name === name);
    return template ? adopt(catalog, template, current) : assign(current, name, catalog);
  }
  function linkInfo(catalog: Catalog, p: Preset) {
    if (!p.link) return;
    const base = bundle(catalog, p.link.bundle);
    const local = p === draft ? editedLink(p, base) : linkedSettings(p);
    const count = local.link.overrides.length;
    const { pending } = resolveLink(local, base);
    const overrides = `${count} override${count === 1 ? "" : "s"}`;
    const summary = `↳ ${base.name.replace(/^Bundled · /, "")} · ${overrides}`;
    return { base, local, pending, overrides, summary };
  }
  async function changeLink(catalog: Catalog, p: Preset, review: boolean) {
    const { base, local, pending } = structuredClone(linkInfo(catalog, p)!);
    const { link } = local;
    if (review) {
      const answer = await ctx.ui.select(`New or changed instructions in ${p.name} (currently off)\n` +
        pending.map(a => a.text).join("\n"), ["Cancel", "Keep off", "Enable updates"]);
      if (answer === "Enable updates") link.approved.push(...pending.map(a => a.fingerprint));
      else if (answer === "Keep off") {
        for (const { id } of pending) {
          if (id === "agents") {
            link.overrides = link.overrides.filter(o => o.kind !== "agents");
            link.overrides.push({ kind: "agents", value: "off" });
          } else {
            link.overrides = link.overrides.filter(o => o.kind !== "rule" || o.id !== id);
            link.overrides.push({ kind: "rule", id, value: null });
          }
        }
      } else return;
    } else {
      const options = link.overrides.map((o, i) => `${i + 1}. ${terminalSafe(overrideLabel(o))}`);
      const answer = await ctx.ui.select(`Reset to inherited  /  ${p.name}\nChoose a setting to follow ${base.name} again.`, options);
      if (!answer) return;
      link.overrides.splice(options.indexOf(answer), 1);
      const restored = resolveLink(local, base).pending.filter(a => !pending.some(old => old.fingerprint === a.fingerprint));
      if (restored.length && !await confirmAction(ctx, "Restore these bundled instructions?\n" +
          restored.map(a => a.text).join("\n"), "Restore instructions")) return;
      link.approved.push(...restored.map(a => a.fingerprint));
    }
    if (p !== draft && !await discard()) return;
    draftCatalog = catalog;
    draft = resolveLink(local, base).preset;
    folds.clear();
    nav.tab = "Startup";
    delete nav.selected.Startup;
  }
  async function disableGlobally(p: Preset, when = "Applies on next startup or /reload") {
    const plan = await globalExtensionPlan(ctx.cwd, controls.agentDir, selfPaths(pi), p.disabledExtensions);
    if (!plan) { ctx.ui.notify("No enabled user extensions to disable.", "info"); return false; }
    const prompt = [`Disable globally from ${terminalSafe(p.name)}?`, "All models and projects · " + when,
      ...plan.paths.map(path => "Disable: " + terminalSafe(path))].join("\n");
    if (!await confirmAction(ctx, prompt, "Disable globally")) return false;
    await plan.save();
    return true;
  }
  async function manage(catalog: Catalog, id?: string) {
    const p = catalog.presets.find(item => "preset:" + item.name === id);
    const target = id === "save" || (p && resume(catalog, p)) ? draft : p;
    const source = target === draft ? draftCatalog : catalog;
    const info = target && linkInfo(source, target);
    const bundled = p && catalog.bundles.has(p.name);
    const options = !p ? ["New from Default"] : bundled ? ["Customize", "View", "Duplicate"]
      : ["Edit", "Duplicate", "Export preset", "Rename", "Delete"];
    if (info?.local.link.overrides.length) options.splice(1, 0, "Reset to inherited");
    if (info?.pending.length) options.splice(1, 0, "Review updates");
    const current = currentModel();
    const useLabel = "Use for " + terminalSafe(current);
    const name = p?.name ?? (id === "preset:Default" ? "Default" : undefined);
    if (name && usable(catalog, name, current)) options.unshift(useLabel);
    const apply = "Apply extension settings globally";
    const restore = "Restore previous extension settings";
    if (id?.startsWith("preset:")) {
      if (hasExtensionUndo(ctx.cwd, controls.agentDir)) options.push(restore);
      else if (p?.disabledExtensions.length && !bundled) options.push(apply);
    }
    const other = draft && draft.name !== p?.name ? " · " + draft.name : "";
    if (dirty()) options.push("Save draft" + other, "Discard draft" + other);
    const choice = await ctx.ui.select(p ? "Manage preset  /  " + p.name : "Presets", options);
    if (!choice) return;
    if (choice === useLabel) return use(catalog, name!, current);
    if (choice === apply || choice === restore) {
      if (dirty()) throw new Error("Save or discard the draft before changing global extension settings.");
      if (choice === apply) {
        if (!await disableGlobally(p!)) return;
      } else {
        const plan = await globalExtensionPlan(ctx.cwd, controls.agentDir, selfPaths(pi));
        if (!plan) return ctx.ui.notify("No global extension changes to restore.", "info");
        const prompt = ["Undo the last global preset application?", "All models and projects · Applies on next startup or /reload",
          ...plan.paths.map(path => "Remove exclusion: " + terminalSafe(path))].join("\n");
        if (!await confirmAction(ctx, prompt, "Restore globally")) return;
        await plan.save();
      }
      ctx.ui.notify("Global extension settings saved. Run /reload to apply here.", "info");
      return;
    }
    if (choice === "Save draft" + other) return save();
    if (choice === "Discard draft" + other) {
      if (await discard()) resetDraft(controls.active);
      return;
    }
    if (choice === "Edit" || choice === "View") return edit(catalog, p);
    if (target && (choice === "Reset to inherited" || choice === "Review updates")) {
      return changeLink(source, target, choice === "Review updates");
    }
    if (choice === "Customize") return edit(catalog, p, "Customize");
    if (!p || choice === "Duplicate") return edit(catalog, p, "Duplicate");
    if (bundled) return;
    if (choice === "Export preset") {
      if (draft?.name === p.name && dirty()) throw new Error("Save or discard the draft before exporting.");
      return exportPreset(ctx, p, controls.agentDir);
    }
    if (!await discard()) return;
    if (choice === "Delete") {
      const impact = p.models.length ? p.models.join(", ") + " will use Default." : "No model assignments.";
      if (!await confirmAction(ctx, `Delete ${p.name}?\n${impact}\nExternal references by name will stop working.`, "Delete preset")) return;
      await controls.commit(ctx, catalog.presets.filter(item => item !== p), catalog);
    } else {
      const name = await askName(catalog, `Rename ${p.name} · update external preset names separately`);
      if (!name) return;
      await controls.commit(ctx, catalog.presets.map(item => item === p ? { ...item, name } : item), catalog);
      nav.selected.Presets = "preset:" + name;
    }
    resetDraft(controls.active);
    folds.clear();
  }
  async function overview(): Promise<Panel> {
    const catalog = controls.catalog;
    const { presets } = catalog;
    const active = controls.active?.name ?? "Default";
    const current = currentModel();
    const items: Item[] = [];
    if (controls.pending()) {
      items.push({ section: ["This session"], enterLabel: "reload", badge: "warning",
        hint: "Reloading resets capture in this session. Other sessions stay unchanged.",
        id: "reload", label: "Apply extension changes", value: "Reload required", source: "Active preset · " + active,
        raw: "Reload user extensions in this Pi session only. Capture resets. Global Pi settings stay unchanged.",
        enter: async () => {
          if (!await discard()) return;
          postponed = undefined;
          await offerReload();
        } });
    }
    const firstPreset = items.length;
    if (draft && dirty()) {
      const estimate = await controls.estimate(ctx, draft);
      items.push({ id: "save", enterLabel: "continue editing", badge: "warning", label: "Unsaved draft · " + draft.name, chars: estimate.chars, value: "Ctrl+S",
        hint: ["Unsaved changes.", toolChanges(estimate.overridden)].filter(Boolean).join(" "),
        source: "Unsaved changes", raw: `Launch tools: ${launchToolsValue(draft)}\nSave before assigning to a model.`,
        opens: true, enter: () => { nav.tab = "Startup"; } });
    }
    // Keep the saved order within each group. A matching name alone is not a link.
    const isBundled = (p: Preset) => catalog.bundles.has(p.name);
    const independent = presets.filter(p => !p.link && !isBundled(p));
    const list = [defaultPreset(), ...independent];
    for (const template of presets.filter(isBundled)) {
      const id = catalog.bundles.get(template.name);
      list.push(template, ...presets.filter(p => p.link?.bundle === id));
    }
    const estimates = await Promise.all(list.map((p, i) => controls.estimate(ctx, i ? p : undefined)));
    list.forEach((p, i) => {
      const { chars, error, instructions, declarations, messages, overridden } = estimates[i];
      const bundled = isBundled(p);
      const purpose = bundled ? bundlePurposes[catalog.bundles.get(p.name)!] : undefined;
      const info = linkInfo(catalog, p);
      const { difference, percent } = startupDelta(chars, estimates[0].chars);
      const delta = percent ?? difference;
      const hint = [info?.pending.length && "Instruction updates held back. Press a → Review updates.", toolChanges(overridden),
        p.launchTools && `Estimated with ${launchToolsValue(p)} only.`,
        bundled ? "Your copy follows updates except for settings you change."
          : info?.pending.length ? undefined
          : info?.local.link.overrides.length ? "Press a → Reset to inherited to remove an override."
          : !i ? "Default applies to models without a preset assignment."
          : p.models.length ? "Assigned to: " + p.models.join(", ") : "No model assignments."].filter(Boolean).join(" ");
      const details = [error, purpose, info && `Follows ${info.base.name} · ${info.overrides}`, ...(info?.local.link.overrides.map(overrideLabel) ?? []),
        "Instructions: ≈ " + tokens(instructions), "Tools: ≈ " + tokens(declarations),
        "Startup messages: ≈ " + tokens(messages), p.disabled.length + " exclusions",
        overridden.size && "Override: " + [...overridden.keys()].join(", "),
        p.descriptions?.length && "Saved description overrides: " + p.descriptions.length,
        p.compactParameters && "Compact tool parameters: on",
        p.compactAt && "Compact at: " + compactAtValue(p.compactAt),
        p.codemode && "Codemode output limit: " + p.codemode.maxOutputTokens.toLocaleString("en-US") + " tokens",
        p.launchExtensions === "providers" && "Worker launches: pi-context and provider only",
        i > 0 && "Launch tools: " + launchToolsValue(p),
        "Rule files: " + (p.rules === "auto" ? "match model" : p.rules.join(", ") || "none"),
        p.bundledRules?.length && "Bundled rules: " + selectedRules(p.bundledRules).size,
        "Global AGENTS.md: " + (globalProfile(p.agents)?.label ?? p.agents),
        p.allowedExtensions ? "Allowed extensions (plus pi-context): " : "Disabled extensions: "];
      const extensions = p.allowedExtensions ?? p.disabledExtensions;
      const describe = (extensions: string[]) => details.filter(Boolean).join("\n") + (extensions.join(", ") || "none");
      items.push({ id: "preset:" + p.name, label: p.name, badge: p.name === active ? "active" : undefined,
        preset: bundled ? "template" : !i ? undefined : {
          branch: info ? (list[i + 1]?.link?.bundle === info.local.link.bundle ? "├" : "└") : undefined,
          note: info?.overrides ?? "Independent", updates: info?.pending.length,
        },
        launchTools: p.launchTools?.join(", "), enterLabel: bundled ? "create linked copy" : i ? "edit preset" : "open startup",
        purpose, hint,
        chars, value: (i ? (delta > 0 ? "+" : "") + delta + (percent === undefined ? " tok" : "%") : "base") + (error ? " ⚠" : ""),
        source: "≈ " + tokens(chars) + " startup tokens" + (p.launchTools ? " with launch tools" : "") + " · " + (bundled ? "Read-only template" : p.models.length ? p.models.join(", ") : i ? "Unassigned" : "All other models"),
        raw: describe(extensions), preview: describe(extensions.map(extensionName)),
        use: usable(catalog, p.name, current) ? () => use(catalog, p.name, current) : undefined,
        useLabel: "use for " + terminalSafe(current),
        opens: !bundled, enter: () => bundled ? edit(catalog, p, "Customize") : edit(catalog, i ? p : undefined) });
    });
    items[firstPreset].section = ["Presets", "≈ Tokens  vs base"];
    items.push({ id: "new", enterLabel: "create", badge: "action", label: "+ New preset", source: "Start from Default", raw: "Edit Startup, Instructions and Extensions, then Ctrl+S to save.", enter: () => edit(catalog, undefined, "Duplicate") });
    const firstModel = items.length;
    const assignedModels = presets.flatMap(p => p.models);
    for (const key of new Set([current, ...assignedModels].filter(Boolean))) {
      const name = assignmentName(presets, key);
      items.push({ id: "model:" + key, label: key, value: name, badge: key === current ? "current" : undefined,
        enterLabel: "assign", hint: "Choose a saved preset or Default. The assignment saves immediately.",
        source: "Assign preset", raw: key + " → " + name, enter: () => assign(key) });
    }
    items.push({ id: "assign", enterLabel: "choose model", badge: "action", label: "+ Assign model", source: "All unassigned models use Default",
      raw: "Select an available provider/model, then choose its preset.", enter: async () => {
        const key = await chooseModel(pi, ctx, "Assign model", "choose preset", "Choose a model to assign a preset");
        if (key) await assign(key);
      } });
    items[firstModel].section = ["Model assignments", "Preset"];
    return { title: "Active preset  " + active, summary: current || "This project", items, actions: id => manage(catalog, id) };
  }
  return {
    overview, discard, folds,
    get draft() { return draft; },
    async decorate(panel: Panel) {
      track(panel);
      panel.status = status;
      status = undefined;
      if (nav.tab !== "Startup") controls.hideSnapshot();
      if (nav.tab === "Presets" || nav.tab === "Live" || (nav.tab === "Startup" && controls.showingSnapshot && !draft)) {
        panel.banner = [panel.banner, firstRequestUsage(ctx.sessionManager.getBranch())].filter(Boolean).join("\n");
      }
      if (nav.tab !== "Presets") panel.back = () => { nav.tab = "Presets"; };
      if (nav.tab === "Presets" || isUtility(nav.tab)) {
        if (dirty()) {
          panel.draft = draft!.name;
          panel.save = save;
        }
        return;
      }
      if (nav.tab === "Startup" && controls.showingSnapshot && !draft) return;
      const readOnly = !!draft && draftCatalog.bundles.has(draft.name);
      if (draft) {
        panel.title = "Editing preset  " + draft.name;
        panel.unsaved = dirty();
        const use = [linkInfo(draftCatalog, draft)?.summary, draft.models.length && "Used by " + usedBy(draft)].filter(Boolean).join(" · ");
        panel.banner = [use, panel.banner].filter(Boolean).join("\n");
      }
      if (draft?.launchExtensions === "providers" && nav.tab === "Extensions") {
        panel.note = "Worker launches only load pi-context and the provider. Use --provider-extension for custom providers.";
      }
      if (draft && nav.tab !== "Startup") {
        const { chars, overridden } = await controls.estimate(ctx, draft);
        panel.summary = "≈ " + tokens(chars) + " startup tokens" + (draft.launchTools ? " with launch tools" : "");
        // Toggling a rule here can bring back a Rules group excluded in Startup.
        if (!readOnly) {
          const startup = await controls.panel(ctx, finish, draft, folds);
          const unsent = nav.tab === "Instructions" && markUnsent(panel, startup.items);
          panel.warning = [panel.warning, unsent, startup.warning].filter(Boolean).join("\n") || undefined;
        }
        // Extensions shows live registration sizes, not projected preset costs.
        if (nav.tab === "Extensions" && overridden.size) {
          for (const group of panel.items) {
            const changed = group.children?.filter(tool => overridden.get(tool.label) === tool.source);
            if (!changed?.length) continue;
            group.override = {};
            group.hint = "Override: " + changed.map(tool => tool.label).join(", ") + ". Live tokens show original declarations.";
            for (const tool of changed) {
              tool.override = {};
              tool.hint = "Override in Startup. Live tokens show the original declaration.";
            }
          }
        }
      }
      if (draft && readOnly) {
        panel.title = draft.name + "  ·  Read-only";
        panel.banner = "Presets → Enter to create a linked copy, or a → Duplicate for an independent copy.";
        panel.hint = panel.actions = undefined;
        if (nav.tab === "Startup") panel.warning = undefined;
        function lock(item: Item) {
          item.enter = item.space = item.pick = item.description = undefined;
          item.children?.forEach(lock);
        }
        panel.items.forEach(lock);
      } else if (draft || nav.tab === "Startup") {
        if (draft && nav.tab === "Startup") panel.items.push(compactAtItem(ctx, draft), compactParametersItem(draft), launchToolsItem(ctx, draft));
        panel.save = save;
        if (history.length) panel.undo = undo;
      }
      if (!draft && nav.tab === "Startup") panel.saveLabel = "save as preset";
    },
  };
}
