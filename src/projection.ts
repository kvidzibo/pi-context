import type { BeforeAgentStartEvent, ExtensionAPI, ExtensionCommandContext, ExtensionContext, ToolInfo } from "@earendil-works/pi-coding-agent";
import { coreTool, reserved } from "./sources.ts";
import { applyDescriptions } from "./descriptions.ts";
import { extensionInventory } from "./extensions.ts";
import { currentProfile, customPrompt, projectGuidelines, provisionalPrompt, type PromptContext } from "./models.ts";
import type { Preset } from "./preferences.ts";
import type { Profile } from "./profile.ts";
import { extensionAllowed, real } from "./reload.ts";
import { filterStartup, textBranch, type PromptPreview, type StartupMessage } from "./startup.ts";

export const modelKey = (model: ExtensionContext["model"]) => model ? model.provider + "/" + model.id : "";

type Registry = Pick<ExtensionAPI, "getActiveTools" | "getAllTools" | "getCommands" | "events">;
interface SessionSources {
  base?: string;
  forced?: boolean;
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

interface PreviewSection { path: string; section: string; content: string }
interface PreviewRules { path: string; promptGuidelines: string[] }

// Ask only for declarative previews. Replaying before_agent_start can open
// sockets, consume budgets or otherwise change the session.
function contributions(pi: Registry, selectedTools: string[], customPrompt: boolean, allowed?: (path: string) => boolean) {
  const previews = new Map<string, PreviewSection>();
  const guidelines = new Map<string, string>();
  const removed = new Set<string>();
  pi.events.emit("system-prompt:preview-v1", {
    selectedTools: Object.freeze([...selectedTools]),
    customPrompt,
    reply(value: PreviewSection | PreviewRules) {
      if (typeof value?.path !== "string" || !value.path) return;
      if ("promptGuidelines" in value) {
        if (customPrompt || !Array.isArray(value.promptGuidelines)) return;
        const enabled = !allowed || allowed(real(value.path));
        for (const rule of value.promptGuidelines) {
          if (typeof rule !== "string" || !rule.trim() || /[\r\n]/.test(rule)) continue;
          const line = "- " + rule.trim();
          if (enabled) guidelines.set(line, value.path);
          else removed.add(line);
        }
        return;
      }
      if (typeof value.section !== "string" ||
          !/^[\w.-]+$/.test(value.section) || reserved.has(value.section) ||
          typeof value.content !== "string" || !value.content.trim()) return;
      previews.set(value.section, value);
    },
  });

  return { previews, guidelines, removed };
}

const wrapper = (name: string, content: string) => `<${name}>\n${content}\n</${name}>`;

// Identify earlier providers while their original tool selection still applies.
// Remove their contributions only from our saved copy: a future preview may
// legitimately be silent. Never search the preamble or project files for them.
export function projectionBase(pi: Registry, event: BeforeAgentStartEvent) {
  const { systemPrompt: base, systemPromptOptions: options } = event;
  const sections = Object.entries(options.sections ?? {}).filter(([, content]) => content);
  if (options.forceSystemPrompt !== undefined || (!sections.length && !options.promptGuidelines?.length)) return base;
  const tools = options.selectedTools ?? pi.getActiveTools();
  const { previews, guidelines } = contributions(pi, tools, customPrompt(base, options));
  let prompt = base;
  const suffix = sections.map(([name, content]) => "\n\n" + wrapper(name, content)).join("");
  if (suffix && base.endsWith(suffix)) {
    prompt = base.slice(0, -suffix.length);
    for (const [name, content] of sections) {
      if (!previews.has(name)) prompt += "\n\n" + wrapper(name, content);
    }
  }
  if (guidelines.size) {
    // Don't withdraw a bullet shared with another hook or a tool.
    const lines = (options.promptGuidelines ?? []).map(rule => "- " + rule.trim());
    const removed = new Set(lines.filter((line, index) =>
      guidelines.has(line) && lines.indexOf(line) === index && lines.lastIndexOf(line) === index));
    for (const rule of tools.flatMap(name => options.toolGuidelines?.[name] ?? [])) removed.delete("- " + rule.trim());
    if (removed.size) prompt = projectGuidelines(prompt, [], removed);
  }
  return prompt;
}

function previewPrompt(pi: Registry, base: string, selectedTools: string[], custom: boolean,
  retained: string[], allowed?: (path: string) => boolean, preamble?: string) {
  const { previews, guidelines, removed } = contributions(pi, selectedTools, custom, allowed);
  // A handler earlier in the chain may already have supplied its section
  // in the saved base. Match only top-level wrappers, not examples in files.
  let prompt = base;
  if ([...previews.keys()].some(name => base.includes("<" + name + ">"))) {
    // Pi puts custom sections after cwd. Earlier Markdown headings and
    // unterminated fences must not swallow those structured sections.
    const marker = "\n</cwd>";
    const cwd = base.lastIndexOf(marker);
    let cursor = cwd < 0 ? 0 : cwd + marker.length;
    prompt = base.slice(0, cursor);
    for (const child of textBranch(base.slice(cursor)).children) {
      const start = base.indexOf(child.raw, cursor);
      const end = start + child.raw.length;
      if (child.source.startsWith("section:") && previews.has(child.source.slice(8))) {
        prompt += base.slice(cursor, start).replace(/\n\n$/, "");
      } else prompt += base.slice(cursor, end);
      cursor = end;
    }
    prompt += base.slice(cursor);
  }
  // Remove earlier hooks' disabled bullets only if no other source keeps
  // the rule. Pi collapses identical bullets before rendering.
  if (removed.size) {
    for (const rule of retained) removed.delete("- " + rule.trim());
    for (const line of guidelines.keys()) removed.delete(line);
  }
  if (guidelines.size || removed.size) prompt = projectGuidelines(prompt, [...guidelines.keys()], removed);
  const preview: PromptPreview = { base: prompt, sections: [], guidelines };
  if (preamble && prompt.startsWith(preamble + "\n\n")) {
    preview.base = preamble;
    preview.sections.push({ raw: prompt.slice(preamble.length + 2) });
  }
  for (const { path, section, content } of previews.values()) {
    if (allowed && !allowed(real(path))) continue;
    const raw = wrapper(section, content);
    preview.sections.push({ path, raw });
    prompt += (prompt ? "\n\n" : "") + raw;
  }
  return { prompt, preview: preview.sections.length || guidelines.size ? preview : undefined };
}

export function projectedStartup(pi: Registry, ctx: PromptContext, agentDir: string, profile: Profile,
  preset: Preset | undefined, { base, forced, snapshot, omitted = [] }: SessionSources) {
  const names = new Set(pi.getActiveTools());
  const allowed = preset?.allowedExtensions || preset?.disabledExtensions.length ? extensionAllowed(preset) : undefined;
  // Pi registers by name: an enabled extension replaces the core definition.
  // Prefer live metadata to remembered declarations at the same priority.
  const effective = new Map<string, ToolInfo>();
  for (const tool of [...pi.getAllTools().filter(t => names.has(t.name)), ...omitted]) {
    const core = coreTool(tool.name, tool.sourceInfo);
    // A shadowed core definition is only a fallback for an active name.
    if (core && !names.has(tool.name)) continue;
    if (!core && allowed && !allowed(real(tool.sourceInfo.path))) continue;
    const current = effective.get(tool.name);
    if (!current || (!core && coreTool(current.name, current.sourceInfo))) effective.set(tool.name, tool);
  }
  const selected = [...effective.values()];
  // Hidden tools can still be called via Codemode and affect prompt guidance.
  for (const name of effective.keys()) names.add(name);
  const selectedTools = [...names].filter(name => effective.has(name));
  const options = ctx.getSystemPromptOptions?.();
  const text = forced && base !== undefined ? base : provisionalPrompt(ctx, agentDir, profile, base, options);
  // A forced prompt is opaque and can already include unwrapped guidance.
  const { prompt, preview } = forced || options?.forceSystemPrompt !== undefined
    ? { prompt: text, preview: undefined }
    : previewPrompt(pi, text, selectedTools, customPrompt(text, options),
      [...profile.bullets, ...(options?.promptGuidelines ?? []), ...selected.flatMap(t => t.promptGuidelines ?? [])], allowed, options?.customPrompt);
  const tools = selected.filter(t => t.exposure !== "hidden");
  const messages: StartupMessage[] = [{ role: "system", content: prompt,
    toolsAdded: tools.map(({ name, description, parameters }) => ({ name, description, parameters })) }, ...startupMessages(ctx, snapshot)];
  return { messages, tools, preview };
}

export async function startupContext(pi: Registry, ctx: ExtensionCommandContext, agentDir: string, preset?: Preset,
  sources: SessionSources = {}) {
  const profile = await currentProfile(ctx, agentDir, preset, sources.base);
  const { messages, tools, preview } = projectedStartup(pi, ctx, agentDir, profile, preset, sources);
  // Match request order: exclusions refer to original declarations, not overrides.
  const filtered = filterStartup(messages, preset?.disabled ?? [], undefined, preview);
  const declared = new Set(filtered[0].toolsAdded?.map(tool => tool.name));
  const extensions = await extensionInventory(pi, ctx.cwd, agentDir,
    tools.filter(tool => declared.has(tool.name)), preset);
  return {
    format: "pi-context-startup-v1",
    note: "Unredacted startup projection for this session, not a provider request. Extension hooks are not replayed.",
    preset: preset?.name ?? "Default", model: modelKey(ctx.model), cwd: ctx.cwd,
    warnings: [profile.rulesError, profile.agentsError].filter(Boolean),
    messages: applyDescriptions(filtered, tools, preset),
    extensions, codemode: preset?.codemode, launchExtensions: preset?.launchExtensions,
  };
}
