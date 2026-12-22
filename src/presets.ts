import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { globalProfile, instructionLibrary, selectedRules } from "./instructions.ts";
import { exportPreset } from "./bundles.ts";
import { modelKey, startupDelta, type startupControls } from "./controls.ts";
import { defaultPreset, validName, type Preset } from "./preferences.ts";
import { confirmAction, tokens, type Item, type Navigation, type Panel } from "./preview.ts";
import { reloadExtensions } from "./reload.ts";
import { extensionName } from "./tree.ts";
import { terminalSafe } from "./capture.ts";

type Controls = ReturnType<typeof startupControls>;

export function presetEditor(pi: ExtensionAPI, ctx: ExtensionCommandContext, controls: Controls, nav: Navigation, finish: () => void) {
  const current = modelKey(ctx.model);
  let draft = controls.active && structuredClone(controls.active);
  if (!controls.pending() && draft) nav.selected.Presets = "preset:" + draft.name;
  const folds = new Set<string>();
  const saved = () => controls.presets.find(p => p.name === draft?.name);
  const dirty = () => !!draft && !isDeepStrictEqual(draft, saved());
  const discard = async () => !dirty() || await confirmAction(ctx,
    `Discard changes to ${draft!.name}?\nThe saved settings will not change.`, "Discard changes", "Keep editing");
  async function askName(title: string) {
    const name = (await ctx.ui.input(title + "\nChoose a unique name other than Default."))?.trim();
    if (name === undefined) return;
    if (!validName(name) || controls.presets.some(p => p.name.toLowerCase() === name.toLowerCase())) {
      throw new Error("Enter a unique name other than Default.");
    }
    return name;
  }
  async function confirmBundle(p: Preset, model?: string) {
    const selected = selectedRules(p.bundledRules);
    const automatic = instructionLibrary().rules.filter(r => r.confirm && selected.has(r.id));
    const action = model ? `Assign ${p.name} to ${terminalSafe(model)}?` : `Duplicate ${p.name}?`;
    return confirmAction(ctx, [action, `Global AGENTS.md: ${p.agents}.`,
      ...automatic.map(r => selected.get(r.id)!.text)].join("\n"), model ? "Assign preset" : "Duplicate");
  }
  async function edit(preset?: Preset, copy = false) {
    if (copy && preset && controls.isBundled(preset) && !await confirmBundle(preset)) return;
    if (!copy && preset?.name === draft?.name) { nav.tab = "Startup"; return; }
    const name = copy ? await askName(preset ? `Duplicate ${preset.name} · model assignments stay with the original`
      : "New preset · start from Default") : undefined;
    if ((copy && !name) || !await discard()) return;
    draft = name ? { ...structuredClone(preset ?? defaultPreset()), name, models: [] } : structuredClone(preset);
    folds.clear();
    nav.tab = "Startup";
    delete nav.selected.Startup;
  }
  async function save() {
    const previous = saved();
    const value = draft ?? defaultPreset();
    const name = draft?.name ?? await askName("Save a named copy · Default stays unchanged");
    if (!name) return;
    if (previous?.models.length && !await ctx.ui.confirm(`Save changes to ${previous.name}?`,
      "Affects assigned models: " + previous.models.join(", "))) return;
    const next = structuredClone({ ...value, name });
    await controls.commit(ctx, previous ? controls.presets.map(p => p === previous ? next : p) : [...controls.presets, next]);
    draft = structuredClone(next);
    nav.tab = "Presets";
    nav.selected.Presets = "preset:" + name;
    ctx.ui.notify("Saved " + name + (next.models.length ? "." : ". Assign it to a model to use it."), "info");
  }
  async function assign(key: string) {
    if (dirty()) throw new Error("Save or discard the draft before assigning a preset.");
    const assigned = controls.presets.find(p => p.models.includes(key))?.name ?? "Default";
    const choices = ["Default", ...controls.presets.map(p => p.name)];
    const name = await ctx.ui.select(`Assign preset to ${terminalSafe(key)}\nCurrent: ${assigned}   ·   Bundled presets require confirmation`,
      [assigned, ...choices.filter(option => option !== assigned)]);
    if (!name || name === assigned) return;
    const target = controls.presets.find(p => p.name === name);
    if (target && controls.isBundled(target) && !await confirmBundle(target, key)) return;
    const next = controls.presets.map(p => ({ ...p, models: p.name === name ?
      [...new Set([...p.models, key])] : p.models.filter(m => m !== key) }));
    await controls.commit(ctx, next);
    draft = structuredClone(key === current ? controls.active : saved());
    folds.clear();
    nav.selected.Presets = "preset:" + (controls.active?.name ?? "Default");
  }
  async function manage(id?: string) {
    const p = controls.presets.find(item => "preset:" + item.name === id);
    const options = !p ? ["New from Default"] : controls.isBundled(p) ? ["View", "Duplicate"]
      : ["Edit", "Duplicate", "Export preset", "Rename", "Delete"];
    if (dirty()) options.push("Save draft", "Discard draft");
    const choice = await ctx.ui.select(p ? "Manage preset  /  " + p.name : "Presets", options);
    if (!choice) return;
    if (choice === "Save draft") return save();
    if (choice === "Discard draft") {
      if (await discard()) draft = structuredClone(controls.active);
      return;
    }
    if (choice === "Edit" || choice === "View") return edit(p);
    if (!p || choice === "Duplicate") return edit(p, true);
    if (controls.isBundled(p)) return;
    if (choice === "Export preset") {
      if (draft?.name === p.name && dirty()) throw new Error("Save or discard the draft before exporting.");
      return exportPreset(ctx, p, controls.agentDir);
    }
    if (!await discard()) return;
    if (choice === "Delete") {
      const impact = p.models.length ? p.models.join(", ") + " will use Default." : "No assigned models.";
      if (!await confirmAction(ctx, `Delete ${p.name}?\n${impact}`, "Delete preset")) return;
      await controls.commit(ctx, controls.presets.filter(item => item !== p));
    } else {
      const name = await askName(`Rename ${p.name} · existing model assignments are kept`);
      if (!name) return;
      await controls.commit(ctx, controls.presets.map(item => item === p ? { ...item, name } : item));
      nav.selected.Presets = "preset:" + name;
    }
    draft = structuredClone(controls.active);
    folds.clear();
  }
  async function overview(): Promise<Panel> {
    const active = controls.active?.name ?? "Default";
    const items: Item[] = [];
    if (controls.pending()) {
      items.push({ section: ["This session"], enterLabel: "reload", badge: "warning",
        hint: "Reloading resets capture in this session. Other sessions stay unchanged.",
        id: "reload", label: "Apply extension changes", value: "Reload required", source: "Active preset · " + active,
        raw: "Reload user extensions in this Pi session only. Capture resets. Global Pi settings stay unchanged.",
        enter: async () => {
          const prompt = `Reload extensions for ${active}?\nCapture resets in this session. Other sessions stay unchanged.`;
          if (!await discard() || !await confirmAction(ctx, prompt, "Reload this session")) return;
          finish();
          await reloadExtensions(ctx, pi, controls.active?.disabledExtensions ?? [], controls.loadout);
        } });
    }
    const firstPreset = items.length;
    if (draft && dirty()) {
      const estimate = await controls.estimate(ctx, draft);
      items.push({ id: "save", enterLabel: "save", badge: "warning", label: "Save draft · " + draft.name, chars: estimate.chars, value: "Ctrl+S",
        override: estimate.overridden.size ? {} : undefined,
        source: "Unsaved changes", raw: "Save before assigning to a model.", enter: save });
    }
    const list = [defaultPreset(), ...controls.presets];
    const estimates = await Promise.all(list.map((p, i) => controls.estimate(ctx, i ? p : undefined)));
    list.forEach((p, i) => {
      const { chars, error, instructions, declarations, messages, overridden } = estimates[i];
      const bundled = controls.isBundled(p);
      const { difference, percent } = startupDelta(chars, estimates[0].chars);
      const delta = percent ?? difference;
      const details = [error, "Instructions: ≈ " + tokens(instructions), "Tools: ≈ " + tokens(declarations),
        "Startup messages: ≈ " + tokens(messages), p.disabled.length + " exclusions",
        overridden.size && "Override: " + [...overridden.keys()].join(", "),
        p.descriptions?.length && "Saved description overrides: " + p.descriptions.length,
        p.codemode && "Codemode output limit: " + p.codemode.maxOutputTokens.toLocaleString("en-US") + " tokens",
        "Rule files: " + (p.rules === "auto" ? "match model" : p.rules.join(", ") || "none"),
        p.bundledRules?.length && "Bundled rules: " + selectedRules(p.bundledRules).size,
        "Global AGENTS.md: " + (globalProfile(p.agents)?.label ?? p.agents), "Disabled extensions: "];
      const describe = (extensions: string[]) => details.filter(Boolean).join("\n") + (extensions.join(", ") || "none");
      items.push({ id: "preset:" + p.name, label: p.name, badge: p.name === active ? "active" : undefined,
        override: overridden.size ? {} : undefined, enterLabel: bundled ? "view preset" : i ? "edit preset" : "open startup",
        hint: bundled ? "Read-only. Press a to duplicate and customize." : !i ? "Default applies to models without a preset assignment." : p.models.length ? "Assigned to: " + p.models.join(", ") : "Not assigned to any model.",
        chars, value: (i ? (delta > 0 ? "+" : "") + delta + (percent === undefined ? " tok" : "%") : "base") + (error ? " ⚠" : ""),
        source: "≈ " + tokens(chars) + " startup tokens · " + (p.models.length ? p.models.join(", ") : i ? "Unassigned" : "All other models"),
        raw: describe(p.disabledExtensions), preview: describe(p.disabledExtensions.map(extensionName)),
        enter: () => edit(i ? p : undefined) });
    });
    items[firstPreset].section = ["Presets", "≈ Startup tokens  vs base"];
    items.push({ id: "new", enterLabel: "create", badge: "action", label: "+ New preset", source: "Start from Default", raw: "Edit Startup, Instructions and Extensions, then Ctrl+S to save.", enter: () => edit(undefined, true) });
    const firstModel = items.length;
    const assigned = controls.presets.flatMap(p => p.models);
    for (const key of new Set([current, ...assigned].filter(Boolean))) {
      const name = controls.presets.find(p => p.models.includes(key))?.name ?? "Default";
      items.push({ id: "model:" + key, label: key, value: name, badge: key === current ? "current" : undefined,
        enterLabel: "assign", hint: "Choosing a local preset or Default saves immediately. Bundled presets require confirmation.",
        source: "Assign preset", raw: key + " → " + name, enter: () => assign(key) });
    }
    items.push({ id: "assign", enterLabel: "choose model", badge: "action", label: "+ Assign model", source: "All unassigned models use Default",
      raw: "Select an available provider/model, then choose its preset.", enter: async () => {
        const keys = [...new Set([current, ...ctx.modelRegistry.getAvailable().map(modelKey)].filter(Boolean))].sort();
        if (!keys.length) throw new Error("No available models.");
        const key = await ctx.ui.select("Assign model  /  1 of 2   ·   Choose a model, then a preset",
          current ? [current, ...keys.filter(k => k !== current)] : keys);
        if (key) await assign(key);
      } });
    items[firstModel].section = ["Model assignments", "Preset"];
    return { title: "Active preset  " + active, summary: current || "This project", items, actions: manage,
      save: dirty() ? save : undefined };
  }
  return {
    overview, discard, folds,
    get draft() { return draft; },
    async decorate(panel: Panel) {
      if (nav.tab !== "Startup") controls.hideSnapshot();
      if (nav.tab === "Presets" || nav.tab === "Capture" || nav.tab === "Live") return;
      if (nav.tab === "Startup" && controls.showingSnapshot && !draft) {
        panel.back = controls.hideSnapshot;
        panel.backLabel = "Default";
        return;
      }
      if (draft) {
        panel.title = "Editing preset  " + draft.name;
        panel.unsaved = dirty();
      }
      if (nav.tab === "Instructions" && pi.getCommands().some(c => c.source === "extension" && c.name === "pi-model-rules")) {
        panel.note = "Standalone pi-model-rules controls injection. Disable it and reload to use pi-context settings.";
      }
      if (draft && nav.tab !== "Startup") {
        const { chars, overridden } = await controls.estimate(ctx, draft);
        panel.summary = "≈ " + tokens(chars) + " startup tokens";
        // Extensions shows live registration sizes, not projected preset costs.
        if (nav.tab === "Extensions" && overridden.size) {
          for (const group of panel.items) {
            const changed = group.children?.filter(tool => overridden.get(tool.label) === tool.source);
            if (!changed?.length) continue;
            group.override = {};
            group.hint = "Override: " + changed.map(tool => tool.label).join(", ") + ". Live tokens show original descriptions.";
            for (const tool of changed) {
              tool.override = {};
              tool.hint = "Override in Startup. Live tokens show the original description.";
            }
          }
        }
      }
      if (draft && controls.isBundled(draft)) {
        panel.title = draft.name + "  ·  Read-only";
        panel.banner = "Duplicate from Presets to customize.";
        panel.hint = panel.actions = undefined;
        function readOnly(item: Item) {
          item.enter = item.space = item.description = undefined;
          item.children?.forEach(readOnly);
        }
        panel.items.forEach(readOnly);
      } else if (draft || nav.tab === "Startup") panel.save = save;
      if (!draft && nav.tab === "Startup") panel.saveLabel = "save as preset";
      panel.back = () => { nav.tab = "Presets"; };
    },
  };
}
