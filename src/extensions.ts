import { real, selfPaths } from "./reload.ts";
import type { Preset } from "./preferences.ts";
import type { ExtensionAPI, ExtensionCommandContext, ResolvedResource, ToolInfo } from "@earendil-works/pi-coding-agent";
import { terminalSafe } from "./capture.ts";
import { confirmAction, tokens, type Item, type Panel } from "./preview.ts";
import { outputLimitItem } from "./codemode.ts";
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
    const children: Item[] = tools.map(tool => {
      const raw = JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters });
      const chars = active.has(tool.name) && tool.exposure !== "hidden" ? raw.length : undefined;
      return { id: "tool:" + tool.name, label: tool.name, source: tool.sourceInfo.path, raw, chars, value: chars === undefined ? "not declared" : "Declared" };
    });
    const declared = children.filter(child => child.chars !== undefined);
    const toolChars = declared.length ? declared.reduce((n, child) => n + child.chars!, 0) : undefined;
    const key = real(path);
    const off = preset?.disabledExtensions.includes(key);
    const codemode = path === "builtin:codemode" && tools.some(t => t.name === "codemode");
    if (codemode) children.push(outputLimitItem(ctx, preset));
    const state = codemode ? "built-in" : !resource ? "read-only" : preset && !resource.enabled ? "off in Pi" : resource.enabled && !off ? "on" : "off";
    const toggle = preset ? resource && (resource.enabled || off) ? () => {
      preset.disabledExtensions = off ? preset.disabledExtensions.filter(p => p !== key) : [...preset.disabledExtensions, key];
    } : undefined : resource && toggles ? async () => {
      const verb = resource.enabled ? "Disable" : "Enable";
      const prompt = `${verb} ${terminalSafe(extensionName(path))} globally?\nGlobal Pi setting  ·  Applies after /reload\n${terminalSafe(resource.path)}`;
      if (!await confirmAction(ctx, prompt, `${verb} globally`)) return;
      await toggles.set(resource, !resource.enabled);
      ctx.ui.notify("Extension settings saved. Run /reload to apply.", "info");
    } : undefined;
    const forget = state === "off in Pi" && off;
    return { id: path, label: extensionName(path) + (forget ? " · saved exclusion" : ""), source: path, value: state, chars: toolChars, children,
      raw: children.map(child => child.label + "   " + (child.chars !== undefined ? "≈ " + tokens(child.chars) : child.value)).join("\n") || "No registered tools.",
      space: toggle, spaceLabel: forget ? "forget exclusion" : state === "on" ? "disable" : "enable" };
  });
  // A removed package or changed symlink is no longer a toggle, but its
  // saved exclusion must remain removable without editing JSON.
  for (const path of preset?.disabledExtensions ?? []) {
    if (entries.get(path)?.resource) continue;
    items.push({ id: "stale:" + path, label: extensionName(path) + " · saved exclusion", value: "unavailable",
      source: path, raw: path, spaceLabel: "forget", space: () => {
        if (preset) preset.disabledExtensions = preset.disabledExtensions.filter(p => p !== path);
      } });
  }
  if (items.length) items[0].section = ["Extension  /  Tool", "≈ Live tokens           State"];
  return { title: "Global Pi settings", summary: items.length + " sources", expanded, items,
    banner: preset ? "Save to apply tool settings. Reload from Presets for extension changes."
      : "Applies globally after /reload. Edit a preset to limit the change." };
}
