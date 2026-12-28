import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createCodemodeExtension, type ExtensionAPI, type ExtensionCommandContext, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { declarationOverride } from "./descriptions.ts";
import { saveCodemodeOnly, validModels, type Preset } from "./preferences.ts";
import type { Item } from "./preview.ts";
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

/** Apply a preset to the tools Pi lists in the codemode section, where declaration overrides don't reach. */
export function shortenTools(tools: ToolInfo[], preset?: Preset): ToolInfo[] {
  if (!preset) return tools;
  const override = declarationOverride(tools, preset);
  const excluded = new Set(preset.disabled.filter(e => e.source === "section:rules").map(e => e.text.trim()));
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
  createCodemodeExtension({ mode: only ? "only" : settings.codemode?.mode ?? "on" })({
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
      const saved = await saveCodemodeOnly(path, model, choice === add);
      // Pi warns on every start when an extension replaces an enabled built-in.
      const { resources, set } = await loadToggles(ctx.cwd, agentDir, true);
      const builtin = resources.find(r => r.path === "builtin:codemode");
      const enabled = !saved.length;
      if (builtin && builtin.enabled !== enabled && !(enabled && other)) await set(builtin, enabled);
      ctx.ui.notify(saved.length && other ? `Saved. Disable ${source}, which also registers codemode, then run /reload.`
        : "Saved. Run /reload to apply.", saved.length && other ? "warning" : "info");
    },
  };
}
