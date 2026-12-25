import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ToolInfo } from "@earendil-works/pi-coding-agent";
import { applyDescriptions } from "./descriptions.ts";
import { extensionInventory } from "./extensions.ts";
import { currentProfile, provisionalPrompt } from "./models.ts";
import type { Preset } from "./preferences.ts";
import type { Profile } from "./profile.ts";
import { extensionAllowed, real } from "./reload.ts";
import { coreTool } from "./tree.ts";
import { filterStartup, type StartupMessage } from "./startup.ts";

export const modelKey = (model: ExtensionContext["model"]) => model ? model.provider + "/" + model.id : "";

type Registry = Pick<ExtensionAPI, "getActiveTools" | "getAllTools" | "getCommands">;
interface SessionSources {
  base?: string;
  snapshot?: StartupMessage[];
  omitted?: ToolInfo[];
}

function startupMessages(ctx: ExtensionContext, snapshot?: StartupMessage[]): StartupMessage[] {
  // A captured custom message can also contain private extension-only details.
  if (snapshot) return snapshot.filter(m => m.role === "custom").map(({ role, customType, content, timestamp }) =>
    ({ role, customType, content, timestamp }));
  const messages: StartupMessage[] = [];
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === "message" && entry.message.role === "user") break;
    if (entry.type === "custom_message") messages.push({ role: "custom", customType: entry.customType, content: entry.content, timestamp: new Date(entry.timestamp).getTime() });
  }
  return messages;
}

export function projectedStartup(pi: Registry, ctx: ExtensionContext, agentDir: string, profile: Profile,
  preset: Preset | undefined, { base, snapshot, omitted = [] }: SessionSources) {
  const prompt = provisionalPrompt(ctx, agentDir, profile, base);
  const names = new Set(pi.getActiveTools());
  const allowed = preset?.allowedExtensions || preset?.disabledExtensions.length ? extensionAllowed(preset) : undefined;
  const tools = [...pi.getAllTools().filter(t => names.has(t.name)), ...omitted]
    .filter(t => t.exposure !== "hidden" && (!allowed || coreTool(t.name, t.sourceInfo) || allowed(real(t.sourceInfo.path))));
  const messages: StartupMessage[] = [{ role: "system", content: prompt,
    toolsAdded: tools.map(({ name, description, parameters }) => ({ name, description, parameters })) }, ...startupMessages(ctx, snapshot)];
  return { messages, tools };
}

export async function startupContext(pi: Registry, ctx: ExtensionCommandContext, agentDir: string, preset?: Preset,
  sources: SessionSources = {}) {
  const profile = await currentProfile(ctx, agentDir, preset, sources.base);
  const { messages, tools } = projectedStartup(pi, ctx, agentDir, profile, preset, sources);
  // Match request order: exclusions refer to original declarations, not overrides.
  const filtered = filterStartup(messages, preset?.disabled ?? []);
  const declared = new Set(filtered[0].toolsAdded?.map(tool => tool.name));
  const extensions = await extensionInventory(pi, ctx.cwd, agentDir,
    tools.filter(tool => declared.has(tool.name)), preset);
  return {
    format: "pi-context-startup-v1",
    note: "Unredacted startup projection for this session, not a provider request. Extension hooks are not replayed.",
    preset: preset?.name ?? "Default", model: modelKey(ctx.model), cwd: ctx.cwd,
    warnings: [profile.rulesError, profile.agentsError].filter(Boolean),
    messages: applyDescriptions(filtered, tools, preset?.descriptions ?? []),
    extensions, codemode: preset?.codemode, launchExtensions: preset?.launchExtensions,
  };
}
