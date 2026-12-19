import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { globalProfiles, instructionLibrary, legacyBundledRules } from "./instructions.ts";
import { defaultPreset, type Preset } from "./preferences.ts";
import { terminalSafe } from "./capture.ts";
import { defaultFolder, resolveRulesDir, saveFolders, type Folder } from "./config.ts";
import { loadProfile, type Profile } from "./profile.ts";
import { confirmAction, type Item, type Panel } from "./preview.ts";
import { flatten, type Branch } from "./startup.ts";

const globalPath = (agentDir: string) => join(agentDir, "AGENTS.md");

export function modelRules(pi: ExtensionAPI, agentDir: string, active: () => Preset | undefined,
  basePrompt?: (prompt: string) => void) {
  let reported: string | undefined;
  pi.on("before_agent_start", async (event, ctx) => {
    // During migration the standalone extension still owns this hook.
    if (pi.getCommands().some(command => command.source === "extension" && command.name === "pi-model-rules")) return;
    basePrompt?.(event.systemPrompt);
    const preset = active();
    if (!preset) return;
    const options = event.systemPromptOptions;
    const global = options.contextFiles?.find(file => file.path === globalPath(agentDir));
    const profile = await loadProfile(agentDir, ctx.model, !!global, preset);
    const issues = errors(profile);
    if (issues && issues !== reported) {
      const warning = "pi-context: " + terminalSafe(issues);
      if (ctx.hasUI) ctx.ui.notify(warning, "warning"); else console.error(warning);
    }
    reported = issues;
    if (global && profile.omitGlobal) options.contextFiles.splice(options.contextFiles.indexOf(global), 1);
    else if (global && profile.replacement) global.content = profile.replacement.content;
    if (profile.bullets.length) {
      if (options.customPrompt) options.sections.model_rules = bullets(profile);
      else options.promptGuidelines.push(...profile.bullets);
    }
  });
}

const bullets = (p: Profile) => p.bullets.map(rule => "- " + rule).join("\n");
const errors = (p: Profile) => [
  p.rulesError && "Rule files not applied: " + p.rulesError,
  p.agentsError && "Global AGENTS.md unchanged: " + p.agentsError,
].filter(Boolean).join("; ");

// Lifecycle events have only a rendered prompt; commands also expose the
// structured inputs. Use Pi's file boundary for status recounts on reload.
type PromptContext = ExtensionContext & Partial<Pick<ExtensionCommandContext, "getSystemPromptOptions">>;
const globalOpen = (agentDir: string) => `<project_instructions path="${globalPath(agentDir)}">\n`;

export function currentProfile(ctx: PromptContext, agentDir: string, preset?: Preset, base?: string) {
  const options = ctx.getSystemPromptOptions?.();
  const global = options ? options.contextFiles?.some(file => file.path === globalPath(agentDir))
    : (base ?? ctx.getSystemPrompt()).includes(globalOpen(agentDir));
  return loadProfile(agentDir, ctx.model, !!global, preset);
}

// Before the first request Pi exposes base prompt inputs but not the prompt
// builder. Project only known changes onto the rendered copy; never replay hooks.
export function provisionalPrompt(ctx: PromptContext, agentDir: string, profile: Profile, base?: string) {
  let text = base ?? ctx.getSystemPrompt();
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
  if (profile.replacement || profile.omitGlobal) {
    const open = globalOpen(agentDir);
    const close = "\n</project_instructions>";
    const start = text.indexOf(open);
    if (start < 0) return text;
    const at = start + open.length;
    const content = options?.contextFiles?.find(file => file.path === globalPath(agentDir))?.content;
    const end = content !== undefined ? at + content.length : text.indexOf(close, at);
    if (end >= at && text.startsWith(close, end) && (content === undefined || text.startsWith(content, at))) {
      if (profile.replacement) text = text.slice(0, at) + profile.replacement.content + text.slice(end);
      else {
        const wrapper = text.slice(start, end + close.length);
        const section = "<project_context>\nProject-specific instructions and guidelines:\n\n" + wrapper + "\n</project_context>";
        text = text.includes(section) ? text.replace("\n\n" + section, "").replace(section, "")
          : text.replace("\n\n" + wrapper, "").replace(wrapper, "");
      }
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
  return { original, path: file.path, content: file.content };
}

function bundledItems(ctx: ExtensionCommandContext, preset: Preset): Item[] {
  const selected = new Set(preset.bundledRules);
  const known = new Set(preset.knownBundledRules ?? legacyBundledRules);
  const status = (id: string) => selected.has(id) ? "on" : known.has(id) ? "off" : "new";
  const { groups, rules } = instructionLibrary();
  async function toggle(ids: string[], enable: boolean) {
    const automation = rules.filter(rule => rule.confirm && ids.includes(rule.id) && !selected.has(rule.id));
    if (enable && automation.length && !await confirmAction(ctx,
      "Enable automatic Git actions in " + preset.name + "?\n" + automation.map(rule => rule.text).join("\n"),
      "Enable automation")) return;
    const previousSize = known.size;
    for (const id of ids) {
      known.add(id);
      if (enable) selected.add(id); else selected.delete(id);
    }
    if (known.size !== previousSize) preset.knownBundledRules = [...known];
    if (selected.size) preset.bundledRules = rules.filter(rule => selected.has(rule.id)).map(rule => rule.id);
    else delete preset.bundledRules;
  }

  return groups.map((group, index) => {
    const ids = group.rules.map(rule => rule.id);
    const count = ids.filter(id => selected.has(id)).length;
    const newCount = ids.filter(id => status(id) === "new").length;
    const all = count === ids.length;
    const raw = group.rules.map(rule => "- " + rule.text).join("\n");
    return {
      section: index === 0 ? ["Bundled rules", "≈ Tokens   Status"] : undefined,
      id: "group:" + group.id, label: group.label + (newCount ? "  ·  " + newCount + " new" : ""),
      value: count + "/" + ids.length,
      source: group.path, raw, chars: raw.length + 1,
      spaceLabel: all ? "disable all" : "enable all", space: () => toggle(ids, !all),
      children: group.rules.map(rule => {
        const value = status(rule.id);
        const on = value === "on";
        const toggleRule = () => toggle([rule.id], !on);
        const action = on ? "disable" : "enable";
        return { id: "rule:" + rule.id, label: rule.label, value,
          source: group.path, raw: rule.text, chars: rule.text.length + 3,
          enterLabel: action, enter: toggleRule, spaceLabel: action, space: toggleRule };
      }),
    };
  });
}

export async function modelPanel(ctx: ExtensionCommandContext, agentDir: string, preset?: Preset, expanded = new Set<string>()): Promise<Panel> {
  // The shared folder editor lists available files even on Default.
  const p = await currentProfile(ctx, agentDir, preset ?? defaultPreset());
  const items: Item[] = [];
  const global = ctx.getSystemPromptOptions().contextFiles?.find(file => file.path === globalPath(agentDir));
  if (preset) {
    const selected = preset.rules;
    const mode = selected === "auto" ? "Match model" : selected.length ? "Selected files" : "None";
    items.push({ id: "mode", label: "Additional rule files", value: mode, enterLabel: "choose mode",
      source: "Choose a mode or toggle individual files below", raw: p.active.flatMap(entry => entry.rules).join("\n"),
      enter: async () => {
        const prompt = `Additional rule files  /  ${preset.name}\nCurrent: ${mode}   ·   Use Space on files to customize.`;
        const answer = await ctx.ui.select(prompt, ["Match model", "Select files", "None"]);
        if (answer === "Match model") preset.rules = "auto";
        if (answer === "Select files") preset.rules = p.active.map(entry => entry.file);
        if (answer === "None") preset.rules = [];
      } });
    const files = selected === "auto" ? p.active.map(r => r.file) : selected;
    for (const rule of p.rules) {
      const on = files.includes(rule.file);
      items.push({ id: "file:" + rule.file, label: "  " + rule.file, value: on ? "on" : "off",
        raw: p.active.find(a => a.file === rule.file)?.rules.join("\n") ?? rule.pattern, source: join(p.rulesDir, rule.file),
        spaceLabel: on ? "exclude" : "include", space: () => {
          preset.rules = on ? files.filter(file => file !== rule.file) : [...files, rule.file];
        } });
    }
  } else {
    items.push({ id: "mode", label: "Additional rule files", value: "None", source: "Default", raw: "No additional rules." });
  }
  items[0].section = ["Rule files", preset ? "" : "Read-only"];
  if (preset) items.unshift(...bundledItems(ctx, preset));
  const choices = [
    { id: "auto", label: "Match model" }, { id: "original", label: "Original" }, { id: "off", label: "Off" },
    ...globalProfiles, ...p.agents.map(a => ({ id: a.file, label: a.file })),
  ];
  const selected = choices.find(c => c.id === preset?.agents);
  const previewOnly = !global && selected && "path" in selected ? selected : undefined;
  const value = preset?.agents === "auto" && p.replacement ? "Auto · " + p.replacement.file : selected?.label ?? preset?.agents;
  items.push({ section: ["Global instructions", "Project files unchanged"], enterLabel: "choose file",
    id: "global", label: "Global AGENTS.md", value: value ?? p.replacement?.file ?? (global ? "original" : "not loaded"),
    enter: preset ? async () => {
      const answer = await ctx.ui.select(`Global AGENTS.md  /  ${preset.name}\nCurrent: ${terminalSafe(value ?? "Original")}   ·   Project instructions stay in place.`,
        choices.map(c => terminalSafe(c.label)));
      const choice = choices.find(c => terminalSafe(c.label) === answer);
      if (!choice) return;
      if ("note" in choice && !await ctx.ui.confirm(`Use ${choice.label} instead of global AGENTS.md?`,
        choice.note + " After choosing, press v to review before saving. Your files stay unchanged.")) return;
      preset.agents = choice.id;
    } : undefined,
    source: previewOnly?.path ?? p.replacement?.path ?? globalPath(agentDir),
    raw: previewOnly ? await readFile(previewOnly.path, "utf8").catch(error => String(error))
      : p.omitGlobal ? "Global file excluded." : p.replacement?.content ?? global?.content ?? "Pi did not load a global AGENTS.md." });
  for (const key of ["rulesDir", "agentsDir"] as const) {
    const label = key === "rulesDir" ? "Rule files" : "AGENTS.md replacements";
    const change = async (key: Folder) => {
      const input = await ctx.ui.input(`${label}  ·  Shared folder for all presets\nCurrent: ${terminalSafe(p[key])}\n` +
        "Enter a trusted absolute path or ~/ path. Leave blank to reset.");
      if (input === undefined) return;
      const next = resolveRulesDir(input);
      if (input.trim() && !next) throw new Error("Use an absolute path or ~/ path.");
      await saveFolders(agentDir, { ...p.folders, [key]: next === defaultFolder(agentDir, key) ? undefined : next });
    };
    items.push({ section: key === "rulesDir" ? ["Shared folders", preset ? "Read-only in presets" : "All presets"] : undefined,
      id: key, label, enterLabel: "edit path", value: p[key], source: p[key], enter: preset ? undefined : () => change(key),
      raw: (key === "rulesDir" ? p.rules : p.agents).map(rule => rule.file + "  ·  " + rule.pattern).join("\n") || "No instruction files." });
  }
  return { title: "Default  ·  Original instructions", summary: ctx.model ? ctx.model.provider + "/" + ctx.model.id : "No model", items, expanded,
    note: errors(p) || (ctx.getSystemPromptOptions().forceSystemPrompt !== undefined ? "Forced prompt overrides these rules."
      : previewOnly ? "Preview only · Pi did not load a global AGENTS.md to replace." : undefined),
    hint: preset ? "Bundled rules add to your instructions. Space toggles a group, rule or file."
      : "To choose rules or replace global instructions, edit a preset." };
}
