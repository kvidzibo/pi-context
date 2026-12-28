import { join } from "node:path";
import { extensionAllowed, real, selfPaths } from "./reload.ts";
import type { Preset } from "./preferences.ts";
import type { ExtensionAPI, ExtensionCommandContext, ResolvedResource, ToolInfo } from "@earendil-works/pi-coding-agent";
import { terminalSafe } from "./capture.ts";
import { confirmAction, tokens, type Item, type Panel } from "./preview.ts";
import { isPiCodemode, outputLimitItem } from "./codemode.ts";
import { codemodeOnlyItem, isCodemodeOnly, isContextCodemode, readCodemodeOnly } from "./codemode-only.ts";
import { chooseModel } from "./model-picker.ts";
import { coreTool } from "./sources.ts";
import { extensionName } from "./tree.ts";
import { loadToggles } from "./toggle.ts";

function extensionSources(pi: Pick<ExtensionAPI, "getCommands">, tools: ToolInfo[], resources: ResolvedResource[], additionalPaths: string[] = []) {
  const entries = new Map<string, { path: string; tools: ToolInfo[]; commands: string[]; resource?: ResolvedResource }>();
  function entry(path: string) {
    const id = real(path);
    if (!entries.has(id)) entries.set(id, { path, tools: [], commands: [] });
    return entries.get(id)!;
  }
  for (const tool of tools) if (!coreTool(tool.name, tool.sourceInfo)) entry(tool.sourceInfo.path).tools.push(tool);
  for (const command of pi.getCommands()) {
    if (command.source === "extension") entry(command.sourceInfo.path).commands.push(command.name);
  }
  for (const resource of resources) entry(resource.path).resource = resource;
  for (const path of additionalPaths) entry(path);
  return entries;
}

export async function extensionInventory(pi: Pick<ExtensionAPI, "getAllTools" | "getCommands">, cwd: string, agentDir: string,
  declared: ToolInfo[], preset?: Preset) {
  const { resources } = await loadToggles(cwd, agentDir, !!preset?.allowedExtensions);
  const self = selfPaths(pi);
  const allowed = extensionAllowed(preset);
  const saved = preset?.allowedExtensions ?? preset?.disabledExtensions ?? [];
  // Keep sources with no projected declarations, including inactive tools and stale exclusions.
  const registered = pi.getAllTools().filter(tool => !coreTool(tool.name, tool.sourceInfo)).map(tool => tool.sourceInfo.path);
  const entries = extensionSources(pi, declared, resources, [...registered, ...saved]);
  return [...entries].map(([id, { path, commands, tools, resource }]) => ({
    path, enabledInUserSettings: resource?.enabled, disabledByPreset: !self.has(id) && !allowed(id),
    registeredCommands: commands, declaredTools: tools.map(tool => tool.name),
  }));
}

export async function extensionsPanel(pi: ExtensionAPI, ctx: ExtensionCommandContext, agentDir: string, expanded: Set<string>, preset?: Preset,
  codemodeOnly: string[] = []): Promise<Panel> {
  const active = new Set(pi.getActiveTools());
  const toggles = await loadToggles(ctx.cwd, agentDir, !!preset).catch(error => {
    ctx.ui.notify("Extension toggles unavailable: " + terminalSafe(String(error)), "warning");
    return undefined;
  });
  const entries = extensionSources(pi, pi.getAllTools(), toggles?.resources ?? []);
  for (const path of selfPaths(pi)) entries.delete(path);
  const allowlist = preset?.allowedExtensions !== undefined;
  const saved = preset?.allowedExtensions ?? preset?.disabledExtensions ?? [];
  const savedLabel = allowlist ? " · allowlisted" : " · saved exclusion";
  const registered = pi.getAllTools();
  const only = registered.some(t => active.has(t.name) && t.name === "codemode" && isContextCodemode(t.sourceInfo.path)) &&
    isCodemodeOnly(pi, ctx.model, codemodeOnly);
  // Pi-context's own codemode does nothing until a model needs it. Keep it reachable when nothing else provides codemode.
  const dormant = registered.some(isPiCodemode) && !readCodemodeOnly(join(agentDir, "context-settings.json")).length;
  const shown = [...entries].filter(([key, { path, tools }]) =>
    !(dormant && !tools.length && !saved.includes(key) && isContextCodemode(path))).map(([, entry]) => entry);
  function togglePath(key: string) {
    if (!preset) return;
    const next = saved.includes(key) ? saved.filter(p => p !== key) : [...saved, key];
    if (allowlist) preset.allowedExtensions = next;
    else preset.disabledExtensions = next;
  }

  const items: Panel["items"] = shown.map(({ path, tools, resource }) => {
    const children: Item[] = tools.map(tool => {
      const raw = JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters });
      const nested = only && active.has(tool.name) && tool.exposure === "direct";
      const chars = active.has(tool.name) && tool.exposure !== "hidden" && !nested ? raw.length : undefined;
      return { id: "tool:" + tool.name, label: tool.name, source: tool.sourceInfo.path, raw, chars, value: nested ? "in codemode" : chars === undefined ? "not declared" : "Declared" };
    });
    const declared = children.filter(child => child.chars !== undefined);
    const toolChars = declared.length ? declared.reduce((n, child) => n + child.chars!, 0) : undefined;
    const key = real(path);
    const listed = saved.includes(key);
    const off = allowlist ? !listed : listed;
    const builtin = path.startsWith("builtin:");
    if (tools.some(isPiCodemode)) children.push(outputLimitItem(ctx, preset));
    if (tools.some(isPiCodemode) || isContextCodemode(path)) children.push(codemodeOnlyItem(ctx, agentDir, path,
      () => chooseModel(pi, ctx, "Codemode only", "add model", "Choose a model that calls tools only from scripts")));
    const state = builtin && !allowlist ? "built-in" : !resource ? "read-only"
      : preset && !resource.enabled ? "off in Pi" : resource.enabled && !off ? "on" : "off";
    const editable = resource && (!builtin || allowlist) && (resource.enabled || listed);
    const toggle = preset ? editable ? () => togglePath(key) : undefined : resource && toggles ? async () => {
      const verb = resource.enabled ? "Disable" : "Enable";
      const prompt = `${verb} ${terminalSafe(extensionName(path))} globally?\nGlobal Pi setting  ·  Applies after /reload\n${terminalSafe(resource.path)}`;
      if (!await confirmAction(ctx, prompt, `${verb} globally`)) return;
      await toggles.set(resource, !resource.enabled);
      ctx.ui.notify("Extension settings saved. Run /reload to apply.", "info");
    } : undefined;
    const forget = state === "off in Pi" && listed;
    return { id: path, label: extensionName(path) + (forget ? savedLabel : ""), source: path, value: state, chars: toolChars, children,
      raw: children.map(child => child.label + "   " + (child.chars !== undefined ? "≈ " + tokens(child.chars) : child.value)).join("\n") || "No registered tools.",
      space: toggle, spaceLabel: forget ? "forget" : state === "on" ? "disable" : "enable" };
  });
  // Removed packages and changed symlinks must remain removable.
  for (const path of saved) {
    if (entries.get(path)?.resource) continue;
    items.push({ id: "stale:" + path, label: extensionName(path) + savedLabel, value: "unavailable",
      source: path, raw: path, spaceLabel: "forget", space: () => togglePath(path) });
  }
  const mode = allowlist ? "Allowlist" : "Denylist";
  if (items.length) items[0].section = [preset ? mode + "  /  Extension" : "Extension  /  Tool", "≈ Live tokens           State"];
  const change = allowlist ? "Use denylist" : "Use allowlist";
  return { title: "Global Pi settings", summary: items.length + " sources", expanded, items,
    actionsLabel: change,
    actions: preset && toggles ? async () => {
      const prompt = allowlist
        ? "Switch to denylist? New extensions and enabled built-ins will load. Keep currently excluded user extensions off."
        : "Switch to allowlist? Keep currently enabled extensions and built-ins. New ones stay off. Pi-context always loads.";
      if (!await confirmAction(ctx, prompt, change)) return;
      const paths = [...entries].filter(([, entry]) => entry.resource?.enabled).map(([key]) => key);
      if (allowlist) {
        preset.disabledExtensions = paths.filter(key => !key.startsWith("builtin:") && !saved.includes(key));
        delete preset.allowedExtensions;
      } else {
        preset.allowedExtensions = paths.filter(key => !saved.includes(key));
        preset.disabledExtensions = [];
      }
    } : undefined,
    banner: preset ? "Save to apply tool settings. Reload from Presets for extension changes."
      : "Applies globally after /reload. Edit a preset to limit the change." };
}
