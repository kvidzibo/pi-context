import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultFolder, InvalidFolders, loadFolders, type Folders } from "./config.ts";
import { listRules, matches, rulesFor, type ModelRef, type Rule } from "./rules.ts";

export const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

export async function loadProfile(agentDir: string, model: ModelRef | undefined, globalLoaded: boolean) {
  let folders: Folders = {};
  let configError: string | undefined;
  try {
    folders = await loadFolders(agentDir);
  } catch (error) {
    configError = reason(error);
    if (error instanceof InvalidFolders) folders = error.valid;
  }

  const rulesDir = folders.rulesDir ?? defaultFolder(agentDir, "rulesDir");
  const agentsDir = folders.agentsDir ?? defaultFolder(agentDir, "agentsDir");
  let rules: Rule[] = [], agents: Rule[] = [];
  let active: Awaited<ReturnType<typeof rulesFor>> = [];
  let replacement: { file: string; content: string } | undefined;
  let rulesError = configError, agentsError = configError ? "Invalid folder configuration" : undefined;
  if (!configError) {
    try {
      rules = await listRules(rulesDir, !folders.rulesDir);
      if (model) active = await rulesFor(rulesDir, model, rules);
    } catch (error) {
      rulesError = reason(error);
    }
    // Independent of rule parsing: a failure in one folder must not disable the other.
    try {
      agents = await listRules(agentsDir, !folders.agentsDir);
      const match = model && globalLoaded && agents.findLast(({ pattern }) => matches(pattern, model));
      if (match) {
        const content = (await readFile(join(agentsDir, match.file), "utf8")).replace(/^\uFEFF/, "");
        if (!content.trim()) throw new Error(`${match.file} is empty`);
        replacement = { file: match.file, content };
      }
    } catch (error) {
      agentsError = reason(error);
    }
  }
  return {
    folders, configError, rulesDir, agentsDir, rules, agents, active,
    bullets: active.flatMap(entry => entry.rules), replacement, rulesError, agentsError, globalLoaded,
  };
}

export type Profile = Awaited<ReturnType<typeof loadProfile>>;
