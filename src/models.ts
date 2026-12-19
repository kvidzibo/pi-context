import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { terminalSafe } from "./capture.ts";
import { defaultFolder, resolveRulesDir, saveFolders, type Folder } from "./config.ts";
import { loadProfile, type Profile } from "./profile.ts";
import type { Item, Panel } from "./preview.ts";
import { flatten, type Branch } from "./startup.ts";

const globalPath = (agentDir: string) => join(agentDir, "AGENTS.md");

export function modelRules(pi: ExtensionAPI, agentDir: string) {
  let reported: string | undefined;
  pi.on("before_agent_start", async (event, ctx) => {
    // During migration the standalone extension still owns this hook.
    if (pi.getCommands().some(command => command.source === "extension" && command.name === "pi-model-rules")) return;
    const options = event.systemPromptOptions;
    const global = options.contextFiles?.find(file => file.path === globalPath(agentDir));
    const profile = await loadProfile(agentDir, ctx.model, !!global);
    const issues = errors(profile);
    if (issues && issues !== reported) {
      const warning = "pi-context: " + terminalSafe(issues);
      if (ctx.hasUI) ctx.ui.notify(warning, "warning"); else console.error(warning);
    }
    reported = issues;
    if (global && profile.replacement) global.content = profile.replacement.content;
    if (profile.bullets.length) {
      if (options.customPrompt) options.sections.model_rules = bullets(profile);
      else options.promptGuidelines.push(...profile.bullets);
    }
  });
}

const bullets = (p: Profile) => p.bullets.map(rule => "- " + rule).join("\n");
const errors = (p: Profile) => [
  p.rulesError && "Rules not applied: " + p.rulesError,
  p.agentsError && "Global AGENTS.md unchanged: " + p.agentsError,
].filter(Boolean).join("; ");

// Lifecycle events have only a rendered prompt; commands also expose the
// structured inputs. Use Pi's file boundary for status recounts on reload.
type PromptContext = ExtensionContext & Partial<Pick<ExtensionCommandContext, "getSystemPromptOptions">>;
const globalOpen = (agentDir: string) => `<project_instructions path="${globalPath(agentDir)}">\n`;

export function currentProfile(ctx: PromptContext, agentDir: string) {
  const options = ctx.getSystemPromptOptions?.();
  const global = options ? options.contextFiles?.some(file => file.path === globalPath(agentDir))
    : ctx.getSystemPrompt().includes(globalOpen(agentDir));
  return loadProfile(agentDir, ctx.model, !!global);
}

// Before the first request Pi exposes base prompt inputs but not the prompt
// builder. Project only known changes onto the rendered copy; never replay hooks.
export function provisionalPrompt(ctx: PromptContext, agentDir: string, profile: Profile) {
  let text = ctx.getSystemPrompt();
  const options = ctx.getSystemPromptOptions?.();
  if (options?.forceSystemPrompt !== undefined) return options.forceSystemPrompt;
  if (profile.bullets.length) {
    const custom = options ? options.customPrompt : text.includes("\n<cwd>\n") && !text.includes("</tools>\n\n<rules>");
    if (custom) {
      const section = "<model_rules>\n" + bullets(profile) + "\n</model_rules>";
      if (!text.includes(section)) text += "\n\n" + section;
    } else {
      text = text.replace(/(<\/tools>\n\n<rules>\n)([\s\S]*?)(\n<\/rules>\n\n<docs>)/,
        (_, start, body: string, end) => {
          const lines = body.split("\n");
          const defaults = ["- Be concise in your responses", "- Show file paths clearly when working with files"];
          const tail = body.endsWith(defaults.join("\n")) ? lines.splice(-2) : [];
          lines.push(...bullets(profile).split("\n"), ...tail);
          return start + [...new Set(lines)].join("\n") + end;
        });
    }
  }
  if (profile.replacement) {
    const open = globalOpen(agentDir);
    const close = "\n</project_instructions>";
    const start = text.indexOf(open);
    if (start < 0) return text;
    const at = start + open.length;
    const content = options?.contextFiles?.find(file => file.path === globalPath(agentDir))?.content;
    const end = content !== undefined ? at + content.length : text.indexOf(close, at);
    if (end >= at && text.startsWith(close, end) && (content === undefined || text.startsWith(content, at))) {
      text = text.slice(0, at) + profile.replacement.content + text.slice(end);
    }
  }
  return text;
}

// Pi deliberately retains the global path on a replacement. Do not attribute
// its contents to AGENTS.md, or to a profile that no longer matches the snapshot.
export function replacementSource(agentDir: string, profile: Profile, roots: Branch[]) {
  const file = profile.replacement;
  if (!file) return;
  const original = globalPath(agentDir);
  const wrapper = `<project_instructions path="${original}">\n${file.content}\n</project_instructions>`;
  if (!flatten(roots).some(node => node.source === "file:" + original && node.raw === wrapper)) return;
  return { original, path: join(profile.agentsDir, file.file), content: file.content };
}

export async function modelPanel(ctx: ExtensionCommandContext, agentDir: string): Promise<Panel> {
  const p = await currentProfile(ctx, agentDir);
  const items: Item[] = [];
  const global = ctx.getSystemPromptOptions().contextFiles?.find(file => file.path === globalPath(agentDir));
  for (const active of p.active) {
    items.push({ id: "rule:" + active.file, label: active.file, value: active.rules.length + (active.rules.length === 1 ? " rule" : " rules"),
      source: join(p.rulesDir, active.file), raw: active.rules.map(rule => "- " + rule).join("\n") });
  }
  items.push({ id: "global", label: "Global AGENTS.md", value: p.replacement?.file ?? (global ? "default" : "not loaded"),
    source: p.replacement ? join(p.agentsDir, p.replacement.file) : globalPath(agentDir),
    raw: p.replacement?.content ?? global?.content ?? "Pi did not load a global AGENTS.md." });
  for (const key of ["rulesDir", "agentsDir"] as const) {
    const label = key === "rulesDir" ? "Rules folder" : "Agents folder";
    const change = async (key: Folder) => {
      const input = await ctx.ui.input(label + " — trusted absolute path; blank resets to default", terminalSafe(p[key]));
      if (input === undefined) return;
      const next = resolveRulesDir(input);
      if (input.trim() && !next) throw new Error("Use an absolute path or ~/ path.");
      await saveFolders(agentDir, { ...p.folders, [key]: next === defaultFolder(agentDir, key) ? undefined : next });
    };
    items.push({ id: key, label, value: p[key], source: p[key], enter: () => change(key),
      raw: (key === "rulesDir" ? p.rules : p.agents).map(rule => rule.file + "  ·  " + rule.pattern).join("\n") || "No profiles." });
  }
  return { title: "Model rules", summary: ctx.model ? ctx.model.provider + "/" + ctx.model.id : "No model", items,
    note: errors(p) || (ctx.getSystemPromptOptions().forceSystemPrompt !== undefined ? "Forced prompt overrides these rules."
      : "Current matches · only global AGENTS.md can be replaced. Project files stay intact.") };
}
