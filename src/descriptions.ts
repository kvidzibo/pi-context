import { isAbsolute } from "node:path";
import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import type { DescriptionOverride, Preset } from "./preferences.ts";
import type { StartupMessage, StartupTool } from "./startup.ts";
import { compactParameters } from "./parameters.ts";
import { real } from "./reload.ts";

// Filtered launches register the resolved entry; older overrides may name
// its user-install symlink. Never transfer an override to a different target.
function matches(tool: ToolInfo, entry: DescriptionOverride) {
  const path = tool.sourceInfo.path;
  return entry.name === tool.name && (entry.source === path ||
    (isAbsolute(path) && isAbsolute(entry.source) && real(entry.source) === path));
}

export function descriptionFor(tool: ToolInfo, entries: DescriptionOverride[]) {
  return entries.find(entry => entry.name === tool.name && entry.source === tool.sourceInfo.path)?.text
    ?? entries.find(entry => matches(tool, entry))?.text;
}

export function setDescription(preset: Preset, tool: ToolInfo, text?: string) {
  const entries = preset.descriptions?.filter(entry => !matches(tool, entry)) ?? [];
  if (text !== undefined) {
    entries.push({ name: tool.name, source: tool.sourceInfo.path, text });
  }
  if (entries.length) preset.descriptions = entries;
  else delete preset.descriptions;
}

// Use the same transform for estimates, exports and requests. Keep originals for
// exact exclusions and never mutate the registry, snapshots or saved messages.
export function declarationOverride(tools: ToolInfo[], preset?: Preset) {
  if (!preset?.descriptions?.length && !preset?.compactParameters) return;
  const registered = new Map(tools.map(tool => [tool.name, tool]));
  return (declaration: StartupTool): StartupTool => {
    const tool = registered.get(declaration.name);
    if (!tool || typeof declaration.description !== "string") return declaration;
    const base = tool.description.trim();
    // Preserve Pi's return hints and older Codemode catalogs. Skip other loadouts.
    const exact = declaration.description === tool.description;
    if (!exact && !declaration.description.startsWith(base + "\n\nCodemode: ") &&
        !(tool.name === "codemode" && declaration.description.startsWith(base + "\n\nNested tools:"))) return declaration;
    const text = descriptionFor(tool, preset.descriptions ?? []);
    const parameters = preset.compactParameters && tool.sourceInfo.path === "builtin:" + tool.name
      ? compactParameters(tool.name, declaration.parameters) : undefined;
    if (text === undefined && !parameters) return declaration;
    return {
      ...declaration,
      description: text === undefined ? declaration.description : text + (exact ? "" : declaration.description.slice(base.length)),
      ...(parameters && { parameters }),
    };
  };
}

export function applyDescriptions<T extends StartupMessage>(messages: T[], tools: ToolInfo[], preset?: Preset): T[] {
  const override = declarationOverride(tools, preset);
  if (!override) return messages;
  return messages.map(message => message.role === "system" && message.toolsAdded?.length
    ? { ...message, toolsAdded: message.toolsAdded.map(override) } : message);
}
