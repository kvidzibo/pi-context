import type { BeforeAgentStartEvent, ExtensionAPI, ExtensionCommandContext, ExtensionContext, ToolInfo } from "@earendil-works/pi-coding-agent";
import { coreTool, reserved } from "./sources.ts";
import { codemodeSection, isCodemodeOnly, isContextCodemode } from "./codemode-only.ts";
import { applyDescriptions } from "./descriptions.ts";
import { extensionInventory } from "./extensions.ts";
import { currentProfile, customPrompt, projectGuidelines, provisionalPrompt, type PromptContext } from "./models.ts";
import type { Preset } from "./preferences.ts";
import type { Profile } from "./profile.ts";
import { extensionAllowed, real } from "./reload.ts";
import { filterStartup, textBranch, type PromptPreview, type StartupMessage } from "./startup.ts";

export const modelKey = (model: ExtensionContext["model"]) => model ? model.provider + "/" + model.id : "";

type Registry = Pick<ExtensionAPI, "getActiveTools" | "getAllTools" | "getCommands" | "events"> &
  Partial<Pick<ExtensionAPI, "getPendingNamespaces" | "getSettings">>;
export interface SessionSources {
  base?: string;
  forced?: boolean;
  snapshot?: StartupMessage[];
  omitted?: ToolInfo[];
  codemodeOnly?: string[];
  /** Project a launch with only these tools instead of the session's. */
  launchTools?: string[];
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
  retained: string[], allowed?: (path: string) => boolean, preamble?: string, codemode?: PreviewSection, hidden: ToolInfo[] = []) {
  const { previews, guidelines, removed } = contributions(pi, selectedTools, custom, allowed);
  if (codemode) previews.set(codemode.section, codemode);
  for (const rule of hidden.flatMap(t => t.promptGuidelines ?? [])) removed.add("- " + rule.trim());
  // Pi appends hook sections (including our model rules) after cwd. Keep
  // those boundaries even for providers that never reply to preview events.
  const marker = "\n</cwd>";
  const cwd = base.lastIndexOf(marker);
  const end = cwd < 0 ? 0 : cwd + marker.length;
  let prompt = base;
  const sections: PromptPreview["sections"] = [];
  if (end && end < base.length) {
    const tail = base.slice(end);
    const children = textBranch(tail).children;
    // Split only a complete sequence of Pi wrappers, never arbitrary text.
    if (children.every(child => child.source.startsWith("section:")) &&
        children.map(child => "\n\n" + child.raw).join("") === tail) {
      prompt = base.slice(0, end);
      for (const child of children) {
        if (!previews.has(child.source.slice(8))) sections.push({ raw: child.raw });
      }
    }
  } else if (!end && [...previews.keys()].some(name => base.includes("<" + name + ">"))) {
    // Older rendered prompts may lack cwd. Replace only top-level sections.
    let cursor = 0;
    prompt = "";
    for (const child of textBranch(base).children) {
      const start = base.indexOf(child.raw, cursor);
      const next = start + child.raw.length;
      if (child.source.startsWith("section:") && previews.has(child.source.slice(8))) {
        prompt += base.slice(cursor, start).replace(/\n\n$/, "");
      } else prompt += base.slice(cursor, next);
      cursor = next;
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
  // Lifecycle contexts expose only the rendering. Pi always follows its
  // custom preamble with the first of these built-in wrappers, ending in cwd.
  if (custom && !preamble && end) {
    const boundary = prompt.search(/\n\n<(?:addendum|project_context|skills|model|cwd)>\n/);
    if (boundary > 0) preamble = prompt.slice(0, boundary);
  }
  const preview: PromptPreview = { base: prompt, sections, guidelines };
  if (preamble && prompt.startsWith(preamble + "\n\n")) {
    preview.base = preamble;
    sections.unshift({ raw: prompt.slice(preamble.length + 2) });
  }
  for (const { path, section, content } of previews.values()) {
    // An empty section only removes the last run's copy.
    if (!content || (allowed && !allowed(real(path)))) continue;
    sections.push({ path, raw: wrapper(section, content) });
  }
  prompt = [preview.base, ...sections.map(section => section.raw)].filter(Boolean).join("\n\n");
  return { prompt, preview: sections.length || guidelines.size ? preview : undefined };
}

// Pi writes this rule itself, only for a shell without search tools.
const shellRule = /^- Use (?:bash|PowerShell|bash or PowerShell) for file operations like /;

/** Rewrite Pi's generated tool and rule lists for other tools, in Pi's order so that saved exclusions still match. */
function relist(text: string, tools: ToolInfo[], previous: ToolInfo[], kept: string[], snippets: Record<string, string> = {}) {
  const rules = (list: ToolInfo[]) => list.flatMap(t => t.promptGuidelines ?? []).map(rule => "- " + rule.trim());
  const names = tools.map(t => t.name);
  const [bash, powershell] = ["bash", "powershell"].map(name => names.includes(name));
  const shell = (bash || powershell) && !["grep", "find", "ls"].some(name => names.includes(name))
    ? [bash && !powershell ? "- Use bash for file operations like ls, rg, find"
      : `- Use ${bash ? "bash or " : ""}PowerShell for file operations like listing, searching, and finding files`] : [];
  const next = [...new Set([...shell, ...rules(tools)])];
  const removed = new Set(rules(previous));
  for (const rule of kept) removed.delete("- " + rule.trim());
  return text.replace(/<tools>\n([\s\S]*?)\n<\/tools>\n\n<rules>\n([\s\S]*?)\n<\/rules>(?=\n\n<docs>)/, (_, list: string, body: string) => {
    const tail = list.lastIndexOf("\n\n");
    const lines = list.slice(0, tail < 0 ? undefined : tail).split("\n");
    const summaries = names.flatMap(name => lines.find(line => line.startsWith(`- ${name}: `)) ?? (snippets[name] ? `- ${name}: ${snippets[name]}` : []));
    const rest = body.split("\n").filter(line => !removed.has(line) && !next.includes(line) && !shellRule.test(line));
    return `<tools>\n${summaries.join("\n") || "(none)"}${tail < 0 ? "" : list.slice(tail)}\n</tools>\n\n<rules>\n${[...next, ...rest].join("\n")}\n</rules>`;
  });
}

export function projectedStartup(pi: Registry, ctx: PromptContext, agentDir: string, profile: Profile,
  preset: Preset | undefined, { base, forced, snapshot, omitted = [], codemodeOnly, launchTools }: SessionSources) {
  const session = new Set(pi.getActiveTools());
  const names = new Set(launchTools ?? session);
  const allowed = preset?.allowedExtensions || preset?.disabledExtensions.length ? extensionAllowed(preset) : undefined;
  // Pi registers by name: an enabled extension replaces the core definition.
  // Prefer live metadata to remembered declarations at the same priority.
  const effective = new Map<string, ToolInfo>();
  for (const tool of [...pi.getAllTools().filter(t => names.has(t.name)),
    ...launchTools ? omitted.filter(t => names.has(t.name)) : omitted]) {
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
  const codemode = selected.find(t => t.name === "codemode" && isContextCodemode(t.sourceInfo.path));
  const only = !!codemode && isCodemodeOnly(pi, ctx.model, codemodeOnly);
  const listed = new Map([...pi.getAllTools().filter(t => !allowed || coreTool(t.name, t.sourceInfo) || allowed(real(t.sourceInfo.path))),
    ...selected].map(t => [t.name, t]));
  const section = codemode && codemodeSection(pi, [...listed.values()], selectedTools, only, preset);
  // Pi leaves these out of the request and its tool and rule lists. The section declares them instead.
  const hidden = new Set(only && section !== undefined ? selected.filter(t => t.exposure === "direct") : []);
  const text = forced && base !== undefined ? base : provisionalPrompt(ctx, agentDir, profile, base, options);
  const custom = customPrompt(text, options);
  // A custom prompt has no generated lists, only examples that can look like them.
  const visible = custom ? text : launchTools
    ? relist(text, selectedTools.map(name => effective.get(name)!), pi.getAllTools().filter(t => session.has(t.name)),
      [...profile.bullets, ...(options?.promptGuidelines ?? [])], options?.toolSnippets)
    : text.replace(/<tools>\n[\s\S]*?\n<\/tools>(?=\n\n<rules>)/, block =>
      block.split("\n").filter(line => ![...hidden].some(t => line.startsWith(`- ${t.name}: `))).join("\n"));
  // A forced prompt is opaque and can already include unwrapped guidance.
  const { prompt, preview } = forced || options?.forceSystemPrompt !== undefined
    ? { prompt: text, preview: undefined }
    : previewPrompt(pi, visible, selectedTools, custom,
      [...profile.bullets, ...(options?.promptGuidelines ?? []), ...selected.filter(t => !hidden.has(t)).flatMap(t => t.promptGuidelines ?? [])], allowed, options?.customPrompt,
      codemode && section !== undefined ? { path: codemode.sourceInfo.path, section: "codemode", content: section }
        // The rendered prompt can hold the session's section.
        : launchTools && !codemode ? { path: "", section: "codemode", content: "" } : undefined, custom ? [] : [...hidden]);
  const tools = selected.filter(t => t.exposure !== "hidden" && !hidden.has(t));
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
