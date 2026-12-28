import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";

// Kept free of Pi imports, so the CLI can read the log too.
export const hash = (text: string, length: number) => createHash("sha256").update(text).digest("hex").slice(0, length);

/** Each agent directory has its own log, so pinned setups don't mix with normal use. */
export function logDirectory(agentDir: string) {
  const path = resolve(agentDir);
  const { XDG_STATE_HOME: custom } = process.env;
  // The XDG specification ignores relative paths.
  const state = custom && isAbsolute(custom) ? custom : join(homedir(), ".local", "state");
  return join(state, "pi-context", "context-log", `${basename(path)}-${hash(path, 8)}`);
}

export const entryPath = (folder: string, number: number) => join(folder, `${String(number).padStart(6, "0")}.json`);
export const entryNumbers = async (folder: string) => (await readdir(folder))
  .filter(name => /^\d{6,}\.json$/.test(name)).map(name => parseInt(name)).sort((a, b) => a - b);
