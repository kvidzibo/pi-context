import { writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { expandDocs, piDir, portableDocs } from "./package-path.ts";
import { terminalSafe } from "./capture.ts";
import { globalProfile, instructionLibrary } from "./instructions.ts";
import { builtin, validPresets, type Preset } from "./preferences.ts";
import { confirmAction } from "./preview.ts";

// Only stable, agent-relative extension identities. Never guess by tool name or basename.
function extensionId(path: string, agentDir: string) {
  if (!isAbsolute(path)) return;
  const id = relative(agentDir, path).split(sep).join("/");
  if (/^(extensions|npm\/node_modules|git)\//.test(id) && !/[\\:]/.test(id)) return "agent:" + id;
}

// Best effort for free text; the export dialog still requires manual review.
const localPath = /(?:^|[\s"'`=(:])(?:~?\/(?![/>])|[a-z]:[\\/]|\\\\)|file:\/\/|\/(?:home|Users)\//i;

type Portable = Omit<Preset, "models" | "knownBundledRules" | "link">;

export function portablePreset(p: Preset, agentDir: string) {
  if (localPath.test(p.name)) throw new Error("Choose a preset name without local paths before exporting.");
  const omitted: string[] = [];
  const preset: Portable = { name: p.name, rules: [], agents: p.agents, disabledExtensions: [], disabled: [] };
  if (p.rules.length) omitted.push("personal rules");
  if (!["off", "original"].includes(p.agents) && !globalProfile(p.agents)) {
    preset.agents = "original";
    omitted.push("personal AGENTS.md choice (use original)");
  }
  if (p.launchTools) preset.launchTools = p.launchTools;
  if (p.launchExtensions) preset.launchExtensions = p.launchExtensions;
  if (p.tags) preset.tags = p.tags;
  if (p.bundledRules?.length) preset.bundledRules = p.bundledRules;
  if (p.codemode) preset.codemode = { maxOutputTokens: p.codemode.maxOutputTokens };
  if (p.compactParameters === true) preset.compactParameters = true;
  if (p.compactAt) preset.compactAt = p.compactAt;
  if (p.allowedExtensions !== undefined) {
    preset.allowedExtensions = [];
    for (const path of p.allowedExtensions) {
      const id = builtin.test(path) ? path : extensionId(path, agentDir);
      if (id) preset.allowedExtensions.push(id); else omitted.push("local extension");
    }
  }
  for (const path of p.disabledExtensions) {
    const id = extensionId(path, agentDir);
    if (id) preset.disabledExtensions.push(id); else omitted.push("local extension");
  }
  for (const { name, source, text } of p.descriptions ?? []) {
    const id = builtin.test(source) ? source : extensionId(source, agentDir);
    if (id && !localPath.test(name) && !localPath.test(text)) (preset.descriptions ??= []).push({ name, source: id, text });
    else omitted.push("local override");
  }
  for (const { source, text, occurrence, count } of p.disabled) {
    const portable = source === "section:docs" ? portableDocs(text) : text;
    // Never export arbitrary prompt text or local model identities.
    const stock = source === "prompt" && text === "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.\n" ||
      source === "section:model" && text === "<model>\nYou are powered by the model GPT-6.3 Astra (id: gpt-6.3-astra, provider: openai-codex).\n</model>" ||
      source === "section:pinote_task_offers" && (
        text === "<pinote_task_offers>\nWhile no Pinote task is selected: Use pinote_propose when explicitly asked for a task. Otherwise offer one only for new multi-step work that changes things, not for questions, research, read-only inspection or trivial edits. Keep working meanwhile where possible.\n</pinote_task_offers>" ||
        text === "<pinote_task_offers>\nWhile no Pinote task is selected: Do not offer Pinote tasks. Use pinote_propose only when the user explicitly asks for a task.\n</pinote_task_offers>");
    if ((!stock && !/^(section:(tools|docs|rules)|tool:[\w.-]+)$/.test(source)) || localPath.test(portable) || text.includes(piDir)) {
      omitted.push("local exclusion");
    } else preset.disabled.push({ source, text: portable, occurrence, count });
  }
  return { preset, omitted };
}

export function expandPreset(data: Portable, agentDir: string): Preset {
  const path = (id: string) => {
    if (typeof id !== "string") throw new Error("Invalid bundled preset extension ID");
    const resolved = join(agentDir, id.slice("agent:".length));
    if (extensionId(resolved, agentDir) !== id) throw new Error("Invalid bundled preset extension ID");
    return resolved;
  };
  const preset: Preset = {
    ...data, models: [], disabledExtensions: data.disabledExtensions.map(path),
    disabled: data.disabled.map(d => ({ ...d, text: expandDocs(d.text) })),
  };
  if (data.allowedExtensions !== undefined) {
    if (!Array.isArray(data.allowedExtensions)) throw new Error("Invalid bundled preset allowlist");
    preset.allowedExtensions = data.allowedExtensions.map(id => builtin.test(id) ? id : path(id));
  }
  if (data.descriptions) preset.descriptions = data.descriptions.map(d => ({ ...d, source: builtin.test(d.source) ? d.source : path(d.source) }));
  // Require the canonical export shape, including path scope and absence of assignments.
  if (!validPresets([preset]) || !isDeepStrictEqual(portablePreset(preset, agentDir).preset, data)) {
    throw new Error("Invalid bundled preset");
  }
  return preset;
}

export function uniqueName(label: string, names: Set<string>) {
  let name = label;
  for (let n = 2; names.has(name.toLowerCase()); n++) name = `${label} (${n})`;
  names.add(name.toLowerCase());
  return name;
}

export function loadBundles(agentDir: string, local: Pick<Preset, "name">[]) {
  const names = new Set(local.map(p => p.name.toLowerCase()));
  const { presets } = instructionLibrary();
  if ("error" in presets) throw presets.error;
  return presets.files.map(({ id, json }) => {
    const preset = expandPreset(JSON.parse(json), agentDir);
    preset.name = uniqueName("Bundled · " + preset.name, names);
    return { id, preset };
  });
}

export async function exportPreset(ctx: ExtensionCommandContext, p: Preset, agentDir: string) {
  const { preset, omitted } = portablePreset(p, agentDir);
  expandPreset(preset, agentDir);
  const filename = (p.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "preset") + ".json";
  const input = await ctx.ui.input(`Export ${p.name} · new JSON file (relative to ${terminalSafe(ctx.cwd)})\nLeave blank for ${filename}`);
  if (input === undefined) return;
  const path = resolve(ctx.cwd, input.trim() || filename);
  if (!path.endsWith(".json")) throw new Error("Choose a new .json file.");
  const warning = omitted.length ? `\nOmitting ${omitted.length} local settings: ${[...new Set(omitted)].join(", ")}.` : "";
  if (!await confirmAction(ctx, `Export saved ${p.name} to ${terminalSafe(path)}?\nNo model assignments. Exclusions and overrides can contain private text. Review before sharing.${warning}`, "Export preset")) return;
  await writeFile(path, JSON.stringify(preset, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  ctx.ui.notify("Exported " + terminalSafe(path), "info");
}
