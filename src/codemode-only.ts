import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createCodemodeExtension, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { terminalSafe } from "./capture.ts";
import { localPresets, readCatalog } from "./catalog.ts";
import { isPiCodemode } from "./codemode.ts";
import { declarationOverride } from "./descriptions.ts";
import { saveCodemodeOnly, validModels, type Preset } from "./preferences.ts";
import type { Item } from "./preview.ts";
import { extensionAllowed, real } from "./reload.ts";
import { loadToggles } from "./toggle.ts";

/** Synchronous, because extensions must register tools while they load. The menu reports unreadable settings. */
export function readCodemodeOnly(settingsPath: string): string[] {
  try {
    const models = JSON.parse(readFileSync(settingsPath, "utf8")).codemodeOnly;
    return validModels(models) ? models : [];
  } catch { return []; }
}

// The export CLI and the extension enabled in Pi can be different copies.
export function isContextCodemode(path: string) {
  const folder = dirname(path);
  if (basename(path) !== "index.ts" || basename(folder) !== "codemode") return false;
  try {
    return JSON.parse(readFileSync(join(dirname(folder), "package.json"), "utf8")).name === "@kvidzibo/pi-context";
  } catch { return false; }
}

/** Whether pi-context's codemode hides direct tools from this model. Unlisted models follow Pi's setting. */
export function isCodemodeOnly(pi: Partial<Pick<ExtensionAPI, "getSettings">>, model: ExtensionContext["model"], models: string[] = []) {
  return (!!model && models.includes(model.provider + "/" + model.id)) || pi.getSettings?.().codemode?.mode === "only";
}

/** Tools that codemode only leaves out of requests. Pi filters them after every extension hook, so messages still declare them. */
export function hiddenTools(pi: Pick<ExtensionAPI, "getActiveTools" | "getAllTools" | "getSettings">, model: ExtensionContext["model"], models: string[]) {
  const names = new Set(pi.getActiveTools());
  const active = pi.getAllTools().filter(tool => names.has(tool.name));
  const codemode = active.find(isPiCodemode);
  // Only pi-context's codemode knows the listed models. Others follow Pi's setting.
  if (!codemode || !isCodemodeOnly(pi, model, isContextCodemode(codemode.sourceInfo.path) ? models : [])) return new Set<string>();
  return new Set(active.filter(tool => tool.exposure === "direct").map(tool => tool.name));
}

/** Apply a preset to the tools Pi lists in the codemode section, where declaration overrides don't reach. */
export function shortenTools(tools: ToolInfo[], preset?: Preset): ToolInfo[] {
  if (!preset) return tools;
  const override = declarationOverride(tools, preset);
  // An exclusion of one repeated line depends on the others, which aren't known here.
  const excluded = new Set(preset.disabled.filter(e => e.source === "section:rules" && e.count === 1).map(e => e.text.trim()));
  return tools.map(tool => {
    const { description, parameters } = override?.(tool) ?? tool;
    return { ...tool, description, parameters,
      promptGuidelines: tool.promptGuidelines?.filter(rule => !excluded.has("- " + rule.trim())) } as ToolInfo;
  });
}

/** Render the section with Pi's own hook. Undefined when this Pi version has no codemode section. */
export function codemodeSection(pi: Partial<Pick<ExtensionAPI, "getPendingNamespaces" | "getSettings">>, tools: ToolInfo[],
  active: string[], only: boolean, preset?: Preset) {
  let render: ((event: unknown) => void) | undefined;
  const settings = pi.getSettings?.() ?? {};
  createCodemodeExtension({ mode: only ? "only" : "on" })({
    registerTool() {},
    on(name: string, handler: typeof render) { if (name === "before_agent_start") render = handler; },
    getAllTools: () => shortenTools(tools, preset),
    getActiveTools: () => active,
    getPendingNamespaces: () => pi.getPendingNamespaces?.() ?? [],
    getSettings: () => settings,
  } as unknown as ExtensionAPI);
  if (!render) return;
  const sections: Record<string, string> = {};
  render({ systemPromptOptions: { sections } });
  return sections.codemode ?? "";
}

// Presets choose built-in and own codemode separately. Name those that allow the previous provider but not the new one.
async function blockedPresets(ctx: ExtensionCommandContext, agentDir: string, settingsPath: string, source: string, listed: boolean) {
  const { resources } = await loadToggles(ctx.cwd, agentDir, true);
  const own = resources.filter(r => r.enabled && isContextCodemode(r.path)).map(r => real(r.path));
  const builtin = resources.filter(r => r.enabled && r.path === "builtin:codemode").map(r => r.path);
  const next = listed ? own : builtin;
  if (!next.length) return [];
  const previous = listed ? ["builtin:codemode", real(source)] : own;
  const presets = localPresets(await readCatalog(settingsPath, agentDir, () => {}));
  return presets.filter(p => {
    const allowed = extensionAllowed(p);
    return previous.some(allowed) && !next.some(allowed);
  }).map(p => terminalSafe(p.name));
}

export function codemodeOnlyItem(ctx: ExtensionCommandContext, agentDir: string, source: string,
  choose: () => Promise<string | undefined>): Item {
  const path = join(agentDir, "context-settings.json");
  const models = readCodemodeOnly(path);
  const hint = "All presets. These models call tools only from scripts. Applies after /reload.";
  const other = source !== "builtin:codemode" && !isContextCodemode(source);
  return {
    id: "codemode:only", label: "Codemode only", source, hint,
    value: models.length > 1 ? models.length + " models" : models[0] ?? "Off",
    raw: (models.join("\n") || "No models") + "\n" + hint + "\nOther models use Pi's codemode.mode setting.",
    enter: async () => {
      const add = "+ Add model";
      const choice = models.length ? await ctx.ui.select("Codemode only  /  All presets", [...models.map(m => "Remove " + m), add]) : add;
      if (!choice) return;
      const model = choice === add ? await choose() : choice.slice("Remove ".length);
      if (!model) return;
      const adding = choice === add;
      async function setBuiltin(enabled: boolean) {
        const { resources, set } = await loadToggles(ctx.cwd, agentDir, true);
        if (!enabled && !resources.some(r => r.enabled && isContextCodemode(r.path))) {
          throw new Error("Enable pi-context's codemode extension in Pi's user settings first (pi config).");
        }
        const builtin = resources.find(r => r.path === "builtin:codemode");
        if (builtin && builtin.enabled !== enabled && !(enabled && other)) return () => set(builtin, enabled);
      }
      // Overlap for a moment rather than leave no codemode if a step fails: Pi only warns about two.
      if (adding) await setBuiltin(false);
      else if (readCodemodeOnly(path).every(key => key === model)) await (await setBuiltin(true))?.();
      const saved = await saveCodemodeOnly(path, model, adding);
      await (await setBuiltin(!saved.length))?.();
      // Another session can remove the last model meanwhile.
      if (saved.length && !readCodemodeOnly(path).length) await (await setBuiltin(true))?.();
      const blocked = await blockedPresets(ctx, agentDir, path, source, !!saved.length);
      const warnings: string[] = [];
      if (saved.length && other) warnings.push(`Disable ${source}, which also registers codemode.`);
      if (blocked.length) {
        const entry = saved.length ? "codemode" : "builtin:codemode";
        warnings.push(`Enable ${entry} under Extensions in these presets, or they lose Codemode: ${blocked.join(", ")}.`);
      }
      ctx.ui.notify(["Saved.", ...warnings, "Run /reload to apply."].join(" "), warnings.length ? "warning" : "info");
    },
  };
}
