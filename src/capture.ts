import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stringify } from "yaml";
import { normalize } from "./normalize.ts";

export type SaveFormat = "JSON" | "YAML" | "Normalized YAML";

// Paths and errors can contain untrusted terminal control characters.
export function terminalSafe(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, (character) =>
    `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Parse a private file. Native parse errors can quote its text, so name only the file. */
export function parsePrivate(text: string, path: string): any {
  try { return JSON.parse(text); }
  catch { throw new SyntaxError(`Invalid JSON in ${path}`); }
}

/** Multi-line content for display only: keep line breaks and show tabs as spaces. */
export function safeLines(text: string): string {
  return text.replace(/\t/g, "    ").split("\n").map(terminalSafe).join("\n");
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
