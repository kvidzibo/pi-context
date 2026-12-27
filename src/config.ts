import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { updateLocked } from "./locked-file.ts";

const configPath = (agentDir: string) => join(agentDir, "pi-model-rules.json");

export type Folder = "rulesDir" | "agentsDir";
export type Folders = Partial<Record<Folder, string>>;
export const defaultFolder = (agentDir: string, key: Folder) => join(agentDir, key === "rulesDir" ? "model-rules" : "model-agents");

/** Expand a leading `~`; only absolute folders are accepted. */
export function resolveRulesDir(input: string, home = homedir()): string | undefined {
  const text = input.trim();
  const expanded = text === "~" ? home : text.startsWith("~/") ? join(home, text.slice(2)) : text;
  return isAbsolute(expanded) ? resolve(expanded) : undefined;
}

// Keep valid paths available to the repair menu even when the config can't be applied.
export class InvalidFolders extends Error {
  readonly valid: Folders;
  constructor(message: string, valid: Folders) {
    super(message);
    this.valid = valid;
  }
}

export async function loadFolders(agentDir: string): Promise<Folders> {
  const path = configPath(agentDir);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch { value = undefined; }
  const folders: Folders = {};
  const invalid: Folder[] = [];
  for (const key of ["rulesDir", "agentsDir"] as const) {
    const input = (value as Folders | undefined)?.[key];
    if (input === undefined) continue;
    const dir = typeof input === "string" && resolveRulesDir(input);
    if (dir) folders[key] = dir;
    else invalid.push(key);
  }
  if (invalid.length) throw new InvalidFolders(`Invalid config at ${path}: expected absolute paths for ${invalid.join(", ")}`, folders);
  if (!folders.rulesDir && !folders.agentsDir) throw new InvalidFolders(`Invalid config at ${path}: expected rulesDir or agentsDir`, folders);
  return folders;
}

/** Save one folder, keeping changes other sessions made since `previous` was loaded. */
export async function saveFolder(agentDir: string, previous: Folders, key: Folder, dir: string | undefined): Promise<void> {
  const path = configPath(agentDir);
  await updateLocked(path, async () => {
    let checked: Folder[] = [key];
    const latest = await loadFolders(agentDir).catch((error: unknown) => {
      if (!(error instanceof InvalidFolders)) throw error;
      // Repairing drops invalid values, so they must not hide a path this session still shows.
      checked = ["rulesDir", "agentsDir"];
      return error.valid;
    });
    if (checked.some(name => latest[name] !== previous[name] && !(name === key && latest[name] === dir))) {
      throw new Error("Shared folders changed in another session. Check the current paths and retry.");
    }
    const next = { ...latest, [key]: dir };
    return next.rulesDir || next.agentsDir ? `${JSON.stringify(next, null, 2)}\n` : undefined;
  });
}
