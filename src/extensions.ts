import { real, selfPaths } from "./reload.ts";
import type { Preset } from "./preferences.ts";
import type { ExtensionAPI, ExtensionCommandContext, ResolvedResource, ToolInfo } from "@earendil-works/pi-coding-agent";
import { terminalSafe } from "./capture.ts";
import { tokens, type Panel } from "./preview.ts";
import { coreTool, extensionName } from "./tree.ts";
import { loadToggles } from "./toggle.ts";

export async function extensionsPanel(pi: ExtensionAPI, ctx: ExtensionCommandContext, agentDir: string, expanded: Set<string>, preset?: Preset): Promise<Panel> {
  const tools = pi.getAllTools();
  const active = new Set(pi.getActiveTools());
  const commands = pi.getCommands().filter(c => c.source === "extension");
  const self = selfPaths(pi);

  const entries = new Map<string, { path: string; tools: ToolInfo[]; resource?: ResolvedResource }>();
  function entry(path: string) {
    const id = real(path);
    if (self.has(id)) return;
    if (!entries.has(id)) entries.set(id, { path, tools: [] });
    return entries.get(id);
  }
  for (const tool of tools) if (!coreTool(tool.name, tool.sourceInfo)) entry(tool.sourceInfo.path)?.tools.push(tool);
  for (const command of commands) entry(command.sourceInfo.path);

  const toggles = await loadToggles(ctx.cwd, agentDir).catch(error => {
    ctx.ui.notify("Extension toggles unavailable: " + terminalSafe(String(error)), "warning");
    return undefined;
  });
  for (const resource of toggles?.resources ?? []) {
    const row = entry(resource.path);
    if (row) row.resource = resource;
  }

  const items: Panel["items"] = [...entries.values()].map(({ path, tools, resource }) => {
    const children = tools.map(tool => {
      const raw = JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters });
      const chars = active.has(tool.name) && tool.exposure !== "hidden" ? raw.length : undefined;
      return { id: "tool:" + tool.name, label: tool.name, source: path, raw, chars, value: "not declared" };
    });
    const declared = children.filter(child => child.chars !== undefined);
    const estimate = declared.length ? "≈ " + tokens(declared.reduce((n, child) => n + child.chars!, 0)) : "—";
    const key = real(path);
    const off = preset?.disabledExtensions.includes(key);
    const state = !resource ? "read-only" : preset && !resource.enabled ? "off in Pi" : resource.enabled && !off ? "on" : "off";
    const toggle = preset ? resource?.enabled ? () => {
      preset.disabledExtensions = off ? preset.disabledExtensions.filter(p => p !== key) : [...preset.disabledExtensions, key];
    } : undefined : resource && toggles ? async () => {
      const verb = resource.enabled ? "Disable" : "Enable";
      if (!await ctx.ui.confirm(verb + " " + terminalSafe(extensionName(path)) + "?",
        "Change user settings for " + terminalSafe(resource.path) + "? Applies after /reload.")) return;
      await toggles.set(resource, !resource.enabled);
      ctx.ui.notify("Extension settings saved. Run /reload to apply.", "info");
    } : undefined;
    return { id: path, label: extensionName(path), source: path, value: estimate + "   " + state, children,
      raw: children.map(child => child.label + "   " + (child.chars ? "≈ " + tokens(child.chars) : child.value)).join("\n") || "No registered tools.",
      space: toggle, spaceLabel: state === "on" ? "disable" : "enable" };
  });
  // A removed package or changed symlink is no longer a toggle, but its
  // saved exclusion must remain removable without editing JSON.
  for (const path of preset?.disabledExtensions ?? []) {
    if (entries.get(path)?.resource?.enabled) continue;
    items.push({ id: "stale:" + path, label: extensionName(path) + " · saved exclusion", value: "unavailable",
      source: path, raw: path, spaceLabel: "forget", space: () => {
        if (preset) preset.disabledExtensions = preset.disabledExtensions.filter(p => p !== path);
      } });
  }
  return { title: "Extensions", summary: items.length + " sources", expanded, items,
    note: preset ? "Preset only · Reload from Presets to unload disabled extensions, including hooks and commands."
      : "Global Pi settings · Create a preset for isolated extension changes. Global changes need /reload." };
}
