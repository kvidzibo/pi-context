import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { bundledProfileText, bundledTexts, globalProfile } from "./instructions.ts";
import { defaultFolder, InvalidFolders, loadFolders, type Folders } from "./config.ts";
import type { Preset } from "./preferences.ts";
import { listRules, matches, rulesFor, type ModelRef, type Rule } from "./rules.ts";

export const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

export async function loadProfile(agentDir: string, model: ModelRef | undefined, globalLoaded: boolean, preset?: Preset) {
  let folders: Folders = {};
  let configError: string | undefined;
  try {
    if (preset) folders = await loadFolders(agentDir);
  } catch (error) {
    configError = reason(error);
    if (error instanceof InvalidFolders) folders = error.valid;
  }

  const rulesDir = folders.rulesDir ?? defaultFolder(agentDir, "rulesDir");
  const agentsDir = folders.agentsDir ?? defaultFolder(agentDir, "agentsDir");
  let rules: Rule[] = [], agents: Rule[] = [];
  let active: Awaited<ReturnType<typeof rulesFor>> = [];
  let replacement: { file: string; path: string; content: string } | undefined;
  const choice = preset?.agents ?? "original";
  const bundledGlobal = globalProfile(choice);
  let rulesError = configError, agentsError = configError ? "Invalid folder configuration" : undefined;
  if (preset && !configError) {
    try {
      rules = await listRules(rulesDir, !folders.rulesDir);
      const selected = preset.rules;
      if (selected !== "auto") {
        const missing = selected.find(name => !rules.some(r => r.file === name));
        if (missing) throw new Error("Missing rule file: " + missing);
        active = await rulesFor(rulesDir, undefined, rules.filter(r => selected.includes(r.file)));
      } else if (model) active = await rulesFor(rulesDir, model, rules);
    } catch (error) {
      rulesError = reason(error);
    }
    // Independent of rule parsing: a failure in one folder must not disable the other.
    try { agents = await listRules(agentsDir, !folders.agentsDir); }
    catch (error) { agentsError = reason(error); }
  }
  // Explicit built-ins do not depend on the user's folder configuration.
  if (bundledGlobal) agentsError = undefined;
  if (globalLoaded && !agentsError && choice !== "original" && choice !== "off") {
    try {
      const match = choice === "auto" ? model && agents.findLast(({ pattern }) => matches(pattern, model))
        : agents.find(entry => entry.file === choice);
      const path = bundledGlobal?.path ?? (match && join(agentsDir, match.file));
      if (choice.endsWith(".md") && !path) throw new Error("Missing replacement: " + choice);
      if (path) {
        const content = bundledGlobal && preset?.link ? bundledProfileText(path)
          : (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
        if (!content.trim()) throw new Error(`${basename(path)} is empty`);
        replacement = { file: basename(path), path, content };
      }
    } catch (error) {
      agentsError = reason(error);
    }
  }
  const bullets = active.flatMap(entry => entry.rules);
  if (preset?.bundledRules?.length) {
    for (const text of bundledTexts(preset.bundledRules)) {
      if (!bullets.includes(text)) bullets.push(text);
    }
  }
  return {
    folders, configError, rulesDir, agentsDir, rules, agents, active,
    bullets, replacement, rulesError, agentsError, globalLoaded, omitGlobal: preset?.agents === "off",
  };
}

export type Profile = Awaited<ReturnType<typeof loadProfile>>;
