import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { agentExample } from "./examples.ts";
import { modelKey, type startupControls } from "./controls.ts";
import { validName, type Preset } from "./preferences.ts";
import { tokens, type Item, type Navigation, type Panel } from "./preview.ts";
import { reloadExtensions } from "./reload.ts";
import { terminalSafe } from "./capture.ts";

type Controls = ReturnType<typeof startupControls>;

export function presetEditor(pi: ExtensionAPI, ctx: ExtensionCommandContext, controls: Controls, nav: Navigation, finish: () => void) {
  const current = modelKey(ctx.model);
  let draft = controls.active && structuredClone(controls.active);
  if (!controls.pending() && draft) nav.selected.Presets = "preset:" + draft.name;
  const folds = new Set<string>();
  const saved = () => controls.presets.find(p => p.name === draft?.name);
  const dirty = () => !!draft && !isDeepStrictEqual(draft, saved());
  const discard = async () => !dirty() || await ctx.ui.confirm("Discard unsaved changes?", draft!.name);
  const defaults = (): Preset => ({
    name: "Default", models: [], rules: "auto", agents: "auto", disabledExtensions: [],
    disabled: structuredClone(controls.sessionDisabled),
  });
  async function askName() {
    const name = (await ctx.ui.input("Preset name"))?.trim();
    if (name === undefined) return;
    if (!validName(name) || controls.presets.some(p => p.name.toLowerCase() === name.toLowerCase())) {
      throw new Error("Enter a unique name other than Default.");
    }
    return name;
  }
  async function edit(preset?: Preset, copy = false) {
    if (!copy && preset?.name === draft?.name) { nav.tab = "Startup"; return; }
    const name = copy ? await askName() : undefined;
    if ((copy && !name) || !await discard()) return;
    draft = name ? { ...structuredClone(preset ?? defaults()), name, models: [] } : structuredClone(preset);
    folds.clear();
    nav.tab = "Startup";
    delete nav.selected.Startup;
  }
  async function save() {
    const previous = saved();
    const value = draft ?? defaults();
    const name = draft?.name ?? await askName();
    if (!name) return;
    if (previous?.models.length && !await ctx.ui.confirm("Update shared preset?", previous.models.join(", "))) return;
    const next = structuredClone({ ...value, name });
    await controls.commit(ctx, previous ? controls.presets.map(p => p === previous ? next : p) : [...controls.presets, next]);
    draft = structuredClone(next);
    nav.tab = "Presets";
    nav.selected.Presets = "preset:" + name;
    ctx.ui.notify("Saved " + name + (next.models.length ? "." : ". Assign it to a model to use it."), "info");
  }
  async function assign(key: string) {
    if (dirty()) throw new Error("Save or discard the draft before assigning a preset.");
    const name = await ctx.ui.select("Assign preset · " + terminalSafe(key), ["Default", ...controls.presets.map(p => p.name)]);
    if (!name) return;
    const next = controls.presets.map(p => ({ ...p, models: p.name === name ?
      [...new Set([...p.models, key])] : p.models.filter(m => m !== key) }));
    await controls.commit(ctx, next);
    draft = structuredClone(key === current ? controls.active : saved());
    folds.clear();
    nav.selected.Presets = "preset:" + (controls.active?.name ?? "Default");
  }
  async function manage(id?: string) {
    const p = controls.presets.find(item => "preset:" + item.name === id);
    const options = p ? ["Edit", "Duplicate", "Rename", "Delete"] : ["New from Default"];
    if (dirty()) options.push("Save draft", "Discard draft");
    const choice = await ctx.ui.select(p?.name ?? "Presets", options);
    if (!choice) return;
    if (choice === "Save draft") return save();
    if (choice === "Discard draft") {
      if (await discard()) draft = structuredClone(controls.active);
      return;
    }
    if (choice === "Edit") return edit(p);
    if (!p || choice === "Duplicate") return edit(p, true);
    if (!await discard()) return;
    if (choice === "Delete") {
      if (!await ctx.ui.confirm("Delete " + p.name + "?", "Assigned models return to Default.")) return;
      await controls.commit(ctx, controls.presets.filter(item => item !== p));
    } else {
      const name = await askName();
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
      items.push({ id: "reload", label: "Apply extension changes", value: "Reload required", source: "Active preset · " + active,
        raw: "Reload user extensions in this Pi session only. Capture resets. Global Pi settings stay unchanged.",
        enter: async () => {
          if (!await discard() || !await ctx.ui.confirm("Reload extensions for " + active + "?",
            "This reloads Pi resources and resets capture for this session. Other Pi sessions are unchanged.")) return;
          finish();
          await reloadExtensions(ctx, pi, controls.active?.disabledExtensions ?? [], controls.loadout);
        } });
    }
    if (draft && dirty()) {
      const estimate = await controls.estimate(ctx, draft);
      items.push({ id: "save", label: "Save draft · " + draft.name, chars: estimate.chars, value: "Ctrl+S",
        source: "Unsaved changes", raw: "Save before assigning to a model.", enter: save });
    }
    const list = [defaults(), ...controls.presets];
    const estimates = await Promise.all(list.map(p => controls.estimate(ctx, p)));
    const baseline = Math.ceil(estimates[0].chars / 4);
    list.forEach((p, i) => {
      const { chars, error, instructions, declarations, messages } = estimates[i];
      const difference = Math.ceil(chars / 4) - baseline;
      const delta = baseline ? Math.round(100 * difference / baseline) : difference;
      items.push({ id: "preset:" + p.name, label: p.name + (p.name === active ? "  ✓" : ""),
        chars, value: (i ? (delta > 0 ? "+" : "") + delta + (baseline ? "%" : " tok") : "base") + (error ? " ⚠" : ""),
        source: "≈ " + tokens(chars) + " startup tokens · " + (p.models.length ? p.models.join(", ") : i ? "Unassigned" : "All other models"),
        raw: [error, "Instructions: ≈ " + tokens(instructions), "Tools: ≈ " + tokens(declarations),
          "Startup messages: ≈ " + tokens(messages), p.disabled.length + " exclusions", "Rules: " + (p.rules === "auto" ? "match model" : p.rules.join(", ") || "none"),
          "Global AGENTS.md: " + (agentExample(p.agents)?.label ?? p.agents), "Disabled extensions: " + (p.disabledExtensions.join(", ") || "none")].filter(Boolean).join("\n"),
        enter: () => edit(i ? p : undefined) });
    });
    items.push({ id: "new", label: "+ New preset", source: "Start from Default", raw: "Edit Startup, Instructions and Extensions, then Ctrl+S to save.", enter: () => edit(undefined, true) });
    const assigned = controls.presets.flatMap(p => p.models);
    for (const key of new Set([current, ...assigned].filter(Boolean))) {
      const name = controls.presets.find(p => p.models.includes(key))?.name ?? "Default";
      items.push({ id: "model:" + key, label: (key === current ? "Current model · " : "Model · ") + key, value: name,
        source: "Assign preset", raw: key + " → " + name, enter: () => assign(key) });
    }
    items.push({ id: "assign", label: "+ Assign model", source: "All unassigned models use Default",
      raw: "Select an available provider/model, then choose its preset.", enter: async () => {
        const keys = [...new Set([current, ...ctx.modelRegistry.getAvailable().map(modelKey)].filter(Boolean))].sort();
        if (!keys.length) throw new Error("No available models.");
        const key = await ctx.ui.select("Assign model", keys);
        if (key) await assign(key);
      } });
    return { title: "Presets · " + active, summary: "≈ startup tokens", items, actions: manage,
      save: dirty() ? save : undefined,
      note: "✓ Active · Compare for " + (current || "this project") + " · Enter a preset to edit or a model to assign." };
  }
  return {
    overview, discard, folds,
    get draft() { return draft; },
    async decorate(panel: Panel) {
      if (nav.tab === "Presets" || nav.tab === "Capture") return;
      panel.title = (draft?.name ?? "Default · session") + (dirty() ? " *" : "") + " / " + panel.title;
      if (draft && nav.tab === "Instructions" && pi.getCommands().some(c => c.source === "extension" && c.name === "pi-model-rules")) {
        panel.note = "Standalone pi-model-rules controls injection. Disable it and reload to apply these choices.";
      }
      if (draft && nav.tab !== "Startup") panel.summary = "≈ " + tokens((await controls.estimate(ctx, draft)).chars) + " tokens";
      if (draft || nav.tab === "Startup") panel.save = save;
      panel.back = () => { nav.tab = "Presets"; };
    },
  };
}
