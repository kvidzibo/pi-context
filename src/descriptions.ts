import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import type { DescriptionOverride, Preset } from "./preferences.ts";
import type { StartupMessage } from "./startup.ts";

function matches(tool: ToolInfo, entry: DescriptionOverride) {
  return entry.name === tool.name && entry.source === tool.sourceInfo.path;
}

export function descriptionFor(tool: ToolInfo, entries: DescriptionOverride[]) {
  return entries.find(entry => matches(tool, entry))?.text;
}

export function setDescription(preset: Preset, tool: ToolInfo, text?: string) {
  const entries = preset.descriptions?.filter(entry => !matches(tool, entry)) ?? [];
  if (text !== undefined) {
    entries.push({ name: tool.name, source: tool.sourceInfo.path, text });
  }
  if (entries.length) preset.descriptions = entries;
  else delete preset.descriptions;
}

// Filter exact exclusions first. Never edit registered tools, the snapshot, or saved messages.
export function applyDescriptions<T extends StartupMessage>(messages: T[], tools: ToolInfo[], entries: DescriptionOverride[]): T[] {
  const registered = new Map(tools.map(tool => [tool.name, tool]));
  return messages.map(message => {
    if (message.role !== "system" || !message.toolsAdded?.length) return message;
    const toolsAdded = message.toolsAdded.map(declaration => {
      const tool = registered.get(declaration.name);
      if (!tool || typeof declaration.description !== "string") return declaration;
      const text = descriptionFor(tool, entries);
      if (text === undefined) return declaration;
      if (declaration.description === tool.description) return { ...declaration, description: text };
      // Pi adds return hints to direct tools. Older Pi also appends its tool
      // catalog to codemode itself. Don't erase either or rewrite other loadouts.
      const base = tool.description.trim();
      if (declaration.description.startsWith(base + "\n\nCodemode: ") ||
          (tool.name === "codemode" && declaration.description.startsWith(base + "\n\nNested tools:"))) {
        return { ...declaration, description: text + declaration.description.slice(base.length) };
      }
      return declaration;
    });
    return { ...message, toolsAdded };
  });
}
