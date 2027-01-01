import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { BeforeAgentStartEvent, ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bundledProfileText, globalProfiles, instructionLibrary, knownRules, savedRuleIds, selectedRules, type BundledRule } from "./instructions.ts";
import { defaultPreset, type Preset } from "./preferences.ts";
import { terminalSafe } from "./capture.ts";
import { defaultFolder, resolveRulesDir, saveFolder, type Folder } from "./config.ts";
import { loadProfile, type Profile } from "./profile.ts";
import { matches } from "./rules.ts";
import { ask } from "./ask.ts";
import type { Item, Panel } from "./preview.ts";
import { flatten, holdsFile, type Branch } from "./startup.ts";

// Pi loads the first of these from the agent directory, and never a second one.
const globalPaths = (agentDir: string) =>
  ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"].map(name => join(agentDir, name));
function globalFile(agentDir: string, files?: { path: string; content: string }[]) {
  const paths = globalPaths(agentDir);
  return files?.find(file => paths.includes(file.path));
}

// Until the model replies, at the start of a session or after compaction,
// there is no cached conversation for new rules to invalidate.
function hasCache(ctx: ExtensionContext) {
  const branch = ctx.sessionManager.getBranch();
  const compacted = branch.findLastIndex(entry => entry.type === "compaction");
  // A request that fails outright leaves an empty reply.
  return branch.slice(compacted + 1).some(entry =>
    entry.type === "message" && entry.message.role === "assistant" && entry.message.content.length > 0);
}
const promptText = (p: Profile) => JSON.stringify([p.bullets, p.replacement?.content]);

const RULES_STATUS = "pi-context-rules";
export function modelRules(pi: ExtensionAPI, agentDir: string, active: () => Preset | undefined,
  basePrompt?: (event: BeforeAgentStartEvent) => void) {
  let reported: string | undefined;
  // A changed system prompt resets the provider's cache, so rule-file edits wait
  // for a point where it is rebuilt anyway. /reload starts a new instance.
  let pinned: { key: string; profile: Profile } | undefined;
  pi.on("before_agent_start", async (event, ctx) => {
    basePrompt?.(event);
    const preset = active();
    if (!preset) {
      pinned = undefined;
      ctx.ui.setStatus(RULES_STATUS, undefined);
      return;
    }
    const options = event.systemPromptOptions;
    const global = globalFile(agentDir, options.contextFiles);
    const latest = await loadProfile(agentDir, ctx.model, !!global, preset);
    const key = JSON.stringify([ctx.model?.provider, ctx.model?.id, !!global, preset.rules, preset.agents, preset.bundledRules]);
    if (pinned?.key !== key || !hasCache(ctx)) pinned = { key, profile: latest };
    const { profile } = pinned;
    const pending = promptText(profile) !== promptText(latest);
    ctx.ui.setStatus(RULES_STATUS, pending ? "⚠ /reload · rule update pending" : undefined);
    // Warn again when a pending error takes effect.
    const issues = errors(latest) && (pending ? "Pending rule update: " : "") + errors(latest);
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
export type PromptContext = ExtensionContext & Partial<Pick<ExtensionCommandContext, "getSystemPromptOptions">>;
const fileOpen = (path: string) => `<project_instructions path="${path}">\n`;
// Pi puts the global file before project files, which could quote another global path.
const renderedGlobal = (agentDir: string, text: string) => globalPaths(agentDir).map(fileOpen)
  .filter(open => text.includes(open)).sort((a, b) => text.indexOf(a) - text.indexOf(b))[0];

export function currentProfile(ctx: PromptContext, agentDir: string, preset?: Preset, base?: string) {
  const options = ctx.getSystemPromptOptions?.();
  const global = options ? globalFile(agentDir, options.contextFiles)
    : renderedGlobal(agentDir, base ?? ctx.getSystemPrompt());
  return loadProfile(agentDir, ctx.model, !!global, preset);
}

export function customPrompt(text: string, options?: { customPrompt?: string }) {
  return options ? !!options.customPrompt : text.includes("\n<cwd>\n") && !text.includes("</tools>\n\n<rules>");
}

// Pi puts custom bullets before its two closing defaults. Match only the
// standard rules block, never examples in later files or custom sections.
export function projectGuidelines(text: string, add: string[], remove = new Set<string>()) {
  return text.replace(/(<\/tools>\n\n<rules>\n)([\s\S]*?)(\n<\/rules>\n\n<docs>)/,
    (_, start, body: string, end) => {
      const defaults = ["- Be concise in your responses", "- Show file paths clearly when working with files"];
      const lines = body.split("\n").filter(line => !remove.has(line) || defaults.includes(line));
      const tail = body.endsWith(defaults.join("\n")) ? lines.splice(-2) : [];
      const seen = new Set(lines);
      for (const line of add) {
        if (!seen.has(line)) lines.push(line);
        seen.add(line);
      }
      return start + [...lines, ...tail.filter(line => !seen.has(line))].join("\n") + end;
    });
}

// Before the first request Pi exposes base prompt inputs but not the prompt
// builder. Project only known changes onto the rendered copy; never replay hooks.
export function provisionalPrompt(ctx: PromptContext, agentDir: string, profile: Profile, base?: string,
  options = ctx.getSystemPromptOptions?.()) {
  let text = base ?? ctx.getSystemPrompt();
  if (options?.forceSystemPrompt !== undefined) return options.forceSystemPrompt;
  if (profile.bullets.length) {
    if (customPrompt(text, options)) {
      const section = "<model_rules>\n" + bullets(profile) + "\n</model_rules>";
      if (!text.includes(section)) text += "\n\n" + section;
    } else {
      text = projectGuidelines(text, bullets(profile).split("\n"));
    }
  }
  if (profile.replacement || profile.omitGlobal) {
    const file = globalFile(agentDir, options?.contextFiles);
    const open = options ? file && fileOpen(file.path) : renderedGlobal(agentDir, text);
    const close = "\n</project_instructions>";
    if (!open) return text;
    const start = text.indexOf(open);
    if (start < 0) return text;
    const at = start + open.length;
    const content = file?.content;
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
// its contents to that file, or to a profile that no longer matches the snapshot.
export function replacementSource(agentDir: string, profile: Profile, roots: Branch[]) {
  const file = profile.replacement;
  if (!file) return;
  const nodes = flatten(roots);
  const original = globalPaths(agentDir).find(path =>
    holdsFile(nodes, path, fileOpen(path) + file.content + "\n</project_instructions>"));
  if (!original) return;
  return { original, path: file.path, content: file.content };
}

function bundledItems(ctx: ExtensionCommandContext, preset: Preset): Item[] {
  const selected = selectedRules(preset.bundledRules);
  const known = knownRules(preset.knownBundledRules);
  const isNew = (rule: BundledRule) => !selected.has(rule.id) && !known.has(rule.id);
  const { groups } = instructionLibrary();
  async function change(targets: BundledRule[], action: "enable" | "disable" | "cycle" | number) {
    const changes = targets.map(rule => {
      const current = selected.get(rule.id);
      const next = typeof action === "number" ? rule.choices[action] : action === "disable" ? undefined
        : action === "enable" || !current ? current ?? rule.choices[0]
        : rule.choices[rule.choices.indexOf(current) + 1];
      return { rule, current, next };
    });
    const automation = changes.flatMap(({ current, next }) =>
      next?.confirm && next !== current ? [next.text] : []);
    if (automation.length) {
      // A user cycling to Off should never have to consent to automation first.
      const options = ["Cancel", "Enable automation"];
      if (action === "cycle" && changes[0].current) options.push("Turn rule off");
      const answer = await ctx.ui.select("Enable automatic Git actions in " + preset.name + "?\n" + automation.join("\n"), options);
      if (answer === "Turn rule off") changes[0].next = undefined;
      else if (answer !== "Enable automation") return;
    }
    const previousSize = known.size;
    for (const { rule, next } of changes) {
      known.add(rule.id);
      if (next) selected.set(rule.id, next); else selected.delete(rule.id);
    }
    if (known.size !== previousSize) preset.knownBundledRules = [...known];
    const ids = savedRuleIds(selected, preset);
    if (ids.length) preset.bundledRules = ids;
    else delete preset.bundledRules;
  }

  return groups.map((group, index) => {
    const children = group.rules.map(rule => {
      const choice = selected.get(rule.id);
      const variants = rule.choices.length > 1;
      const ruleOptions = variants ? rule.choices.map((c, i) => ({
        text: (i + 1) + ". " + c.text, label: (i + 1) + ". " + (c.label ?? c.text), selected: c === choice,
      })) : undefined;
      const raw = choice?.text ?? ruleOptions?.map(option => option.text).join("\n") ?? rule.choices[0].text;
      const fresh = isNew(rule);
      const value = fresh ? "new" : choice ? choice.label ?? "on" : "off";
      const cycle = () => {
        if (!fresh) return change([rule], "cycle");
        known.add(rule.id);
        preset.knownBundledRules = [...known];
      };
      const action = fresh ? "mark off" : variants ? "cycle" : choice ? "disable" : "enable";
      return { id: "rule:" + rule.id, label: rule.label, value,
        source: group.path, raw, ruleOptions, chars: (choice ?? rule.choices[0]).text.length + 3,
        selectedChars: choice ? choice.text.length + 3 : 0,
        enterLabel: action, enter: cycle, spaceLabel: action, space: cycle,
        pick: variants ? (n: number) => change([rule], n ? n - 1 : "disable") : undefined };
    });
    const count = group.rules.filter(rule => selected.has(rule.id)).length;
    const targets = group.rules.filter(rule => !isNew(rule));
    const newCount = children.length - targets.length;
    const all = count === targets.length;
    const raw = children.map(child => "- " + child.raw).join("\n");
    return {
      section: index === 0 ? ["Bundled rules", "≈ Selected     All    Status"] : undefined,
      id: "group:" + group.id, label: group.label + (newCount ? "  ·  " + newCount + " new" : ""),
      value: count + "/" + children.length,
      source: group.path, raw, chars: children.reduce((sum, child) => sum + child.chars, 0),
      selectedChars: children.reduce((sum, child) => sum + child.selectedChars, 0),
      spaceLabel: (all ? "disable " : "enable ") + (newCount ? "known" : "all"),
      space: targets.length ? () => change(targets, all ? "disable" : "enable") : undefined,
      children,
    };
  });
}

export async function modelPanel(ctx: ExtensionCommandContext, agentDir: string, preset?: Preset, expanded = new Set<string>()): Promise<Panel> {
  // The shared folder editor lists available files even on Default.
  const p = await currentProfile(ctx, agentDir, preset ?? defaultPreset());
  const items: Item[] = [];
  const global = globalFile(agentDir, ctx.getSystemPromptOptions().contextFiles);
  const globalLabel = "Global " + (global ? basename(global.path) : "AGENTS.md");
  if (preset) {
    const selected = preset.rules;
    // Selection follows filenames even when one parse error leaves p.active empty.
    const model = ctx.model;
    const files = selected === "auto" ? p.rules.filter(r => model && matches(r.pattern, model)).map(r => r.file) : selected;
    const mode = selected === "auto" ? "Match model" : selected.length ? "Selected files" : "None";
    items.push({ id: "mode", label: "Additional rule files", value: mode, enterLabel: "choose mode",
      source: "Choose a mode or toggle individual files below", raw: p.active.flatMap(entry => entry.rules).join("\n"),
      enter: async () => {
        const prompt = `Additional rule files  /  ${preset.name}\nCurrent: ${mode}   ·   Use Space on files to customize.`;
        const answer = await ctx.ui.select(prompt, ["Match model", "Select files", "None"]);
        if (answer === "Match model") preset.rules = "auto";
        if (answer === "Select files") preset.rules = files;
        if (answer === "None") preset.rules = [];
      } });
    for (const rule of p.rules) {
      const on = files.includes(rule.file);
      items.push({ id: "file:" + rule.file, label: "  " + rule.file, value: on ? "on" : "off", unsent: on && !!p.rulesError,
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
  let previewText: string | undefined;
  if (previewOnly) {
    try { previewText = preset?.link ? bundledProfileText(previewOnly.path) : await readFile(previewOnly.path, "utf8"); }
    catch (error) { previewText = String(error); }
  }
  const value = preset?.agents === "auto" && p.replacement ? "Auto · " + p.replacement.file : selected?.label ?? preset?.agents;
  items.push({ section: ["Global instructions", "Project files unchanged"], enterLabel: "choose file",
    id: "global", label: globalLabel, value: value ?? p.replacement?.file ?? (global ? "original" : "not loaded"),
    enter: preset ? async () => {
      const answer = await ctx.ui.select(`${globalLabel}  /  ${preset.name}\nCurrent: ${terminalSafe(value ?? "Original")}   ·   Project instructions stay in place.`,
        choices.map(c => terminalSafe(c.label)));
      const choice = choices.find(c => terminalSafe(c.label) === answer);
      if (!choice) return;
      if ("note" in choice && !await ctx.ui.confirm(`Use ${choice.label} instead of ${globalLabel.replace("G", "g")}?`,
        choice.note + " After choosing, press v to review before saving. Your files stay unchanged.")) return;
      preset.agents = choice.id;
    } : undefined,
    source: previewOnly?.path ?? p.replacement?.path ?? global?.path ?? join(agentDir, "AGENTS.md"),
    raw: previewText ?? (p.omitGlobal ? "Global file excluded." : p.replacement?.content ?? global?.content ?? "Pi did not load a global AGENTS.md.") });
  for (const key of ["rulesDir", "agentsDir"] as const) {
    const label = key === "rulesDir" ? "Rule files" : "AGENTS.md replacements";
    const change = async (key: Folder) => {
      let next: string | undefined;
      if (!await ask(ctx, `${label}  ·  Shared folder for all presets`,
        "Enter a trusted absolute path or ~/ path. Clear the field for the default folder.", p[key], input => {
          next = resolveRulesDir(input);
          if (input && (!next || /[\r\n]/.test(input))) throw new Error("Use an absolute path or ~/ path.");
        })) return;
      await saveFolder(agentDir, p.folders, key, next === defaultFolder(agentDir, key) ? undefined : next);
    };
    items.push({ section: key === "rulesDir" ? ["Shared folders", preset ? "Read-only in presets" : "All presets"] : undefined,
      id: key, label, enterLabel: "edit path", value: p[key], source: p[key], enter: preset ? undefined : () => change(key),
      raw: (key === "rulesDir" ? p.rules : p.agents).map(rule => rule.file + "  ·  " + rule.pattern).join("\n") || "No instruction files." });
  }
  return { title: "Default  ·  Original instructions", summary: ctx.model ? ctx.model.provider + "/" + ctx.model.id : "No model", items, expanded,
    warning: errors(p) || undefined,
    note: ctx.getSystemPromptOptions().forceSystemPrompt !== undefined ? "Forced prompt overrides these rules."
      : previewOnly ? "Preview only · Pi did not load a global AGENTS.md to replace." : undefined,
    hint: preset ? "Bundled rules add to your instructions. Group toggles skip New rules."
      : "To choose rules or replace global instructions, edit a preset." };
}
