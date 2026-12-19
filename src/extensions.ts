import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext, ResolvedResource, ToolInfo } from "@earendil-works/pi-coding-agent";
import { terminalSafe } from "./capture.ts";
import { tokens, type Panel } from "./preview.ts";
import { coreTool, extensionName } from "./tree.ts";
import { loadToggles } from "./toggle.ts";

function real(path: string) {
  try { return realpathSync(path); } catch { return path; }
}

export async function extensionsPanel(pi: ExtensionAPI, ctx: ExtensionCommandContext, agentDir: string, expanded: Set<string>): Promise<Panel> {
  const tools = pi.getAllTools();
  const active = new Set(pi.getActiveTools());
  const commands = pi.getCommands().filter(c => c.source === "extension");
  const self = new Set(["../index.ts", "./index.ts"].map(path => real(fileURLToPath(new URL(path, import.meta.url)))));
  for (const c of commands) if (c.name === "pi-context") self.add(real(c.sourceInfo.path));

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

  const items = [...entries.values()].map(({ path, tools, resource }) => {
    const children = tools.map(tool => {
      const raw = JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters });
      const chars = active.has(tool.name) && tool.exposure !== "hidden" ? raw.length : undefined;
      return { id: "tool:" + tool.name, label: tool.name, source: path, raw, chars, value: "not declared" };
    });
    const declared = children.filter(child => child.chars !== undefined);
    const estimate = declared.length ? "≈ " + tokens(declared.reduce((n, child) => n + child.chars!, 0)) : "—";
    const state = resource ? resource.enabled ? "on" : "off" : "read-only";
    const toggle = resource && toggles ? async () => {
      const verb = resource.enabled ? "Disable" : "Enable";
      if (!await ctx.ui.confirm(verb + " " + terminalSafe(extensionName(path)) + "?",
        "Change user settings for " + terminalSafe(resource.path) + "? Applies after /reload.")) return;
      await toggles.set(resource, !resource.enabled);
      ctx.ui.notify("Extension settings saved. Run /reload to apply.", "info");
    } : undefined;
    return { id: path, label: extensionName(path), source: path, value: estimate + "   " + state, children,
      raw: children.map(child => child.label + "   " + (child.chars ? "≈ " + tokens(child.chars) : child.value)).join("\n") || "No registered tools.",
      space: toggle, spaceLabel: resource?.enabled ? "disable" : "enable" };
  });
  return { title: "Extensions", summary: items.length + " sources", expanded, items,
    note: "Current tool definitions · ≈ tokens before loadout. User settings apply after /reload." };
}
