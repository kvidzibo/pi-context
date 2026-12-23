import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stringify } from "yaml";
import { getShellConfig } from "@earendil-works/pi-coding-agent";
import { normalize } from "./normalize.ts";

export type SaveFormat = "JSON" | "YAML" | "Normalized YAML";

// Paths and errors can contain untrusted terminal control characters.
export function terminalSafe(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, (character) =>
    `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * Runs the user's editor command with the directory as its last argument, detached from Pi.
 * Like Pi's own shell commands, it runs in the session directory, in the configured shell.
 * Resolves when the command exits; rejects when it cannot start or exits non-zero.
 */
export function openDirectory(command: string, directory: string, cwd: string, shellPath?: string): Promise<void> {
  return new Promise((done, fail) => {
    // The path is passed as "$1", never interpolated into the shell command.
    // Pi's shell, so Windows finds Git Bash even when no sh is on PATH.
    const { shell, args, commandTransport } = getShellConfig(shellPath);
    if (commandTransport === "stdin") return fail(new Error("this shell cannot pass the directory to the editor command"));
    const child = spawn(shell, [...args, `${command} "$1"`, "sh", directory], { cwd, detached: true, stdio: "ignore" });
    child.once("error", fail);
    child.once("exit", (code, signal) => code === 0 ? done() : fail(new Error(`${command} ${signal ? `was stopped by ${signal}` : `exited with code ${code}`}`)));
    child.unref();
  });
}

export function requestText(payload: unknown, format: SaveFormat) {
  const json = JSON.stringify(payload, null, 2) ?? "null";
  const value = JSON.parse(json);
  return format === "JSON" ? `${json}\n` : stringify(format === "YAML" ? value : {
    format: "pi-context-normalized-v1",
    note: "Transformed reading view; not the exact provider request. Unredacted. Use JSON or YAML for original values.",
    request: normalize(value),
  }, { blockQuote: "literal", lineWidth: 0 });
}

export async function saveRequest(payload: unknown, directory: string, format: SaveFormat, prefix = "request"): Promise<string> {
  const extension = format === "JSON" ? ".json" : format === "YAML" ? ".yml" : ".normalized.yml";
  const now = new Date();
  const pad = (number: number, width = 2) => String(number).padStart(width, "0");
  // Local datetime first, so names sort chronologically.
  const datetime = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`;
  const path = join(directory, `${datetime}-${prefix}-${randomUUID().slice(0, 8)}${extension}`);
  await writeFile(path, requestText(payload, format), { mode: 0o600, flag: "wx" });
  return path;
}
