import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import type { StartupMessage } from "./startup.ts";

type Messages = Parameters<typeof getCurrentSystemMessage>[0];
type Parts = Record<string, string>;
export interface Origin { model: string; preset: string; mode: string; session: string; cwd: string }
/** What the transcript doesn't expose: loaded instruction files, any forced prompt and the preset's filter. */
export interface Source {
  files: { path: string; content: string }[];
  forced?: string;
  filter<T extends StartupMessage>(messages: T[]): T[];
}
export interface Change { part: string; added: string[]; removed: string[] }

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// mkdtemp suffixes and remaining budgets differ on every launch. Six lowercase
// letters are more likely a word.
const temporary = new RegExp(`(${escape(tmpdir() + sep)}[\\w.-]*-)(?=[a-z]*[A-Z0-9])[A-Za-z0-9]{6}(?![\\w-])`, "g");

// Files can quote these tags, so only Pi's exact rendering is split. A section
// rewritten by another extension is dropped rather than guessed at.
function globalInstructions(section: string, files: Source["files"], agentDir: string) {
  const render = (list: Source["files"]) => list.map(({ path, content }) =>
    `<project_instructions path="${path}">\n${content}\n</project_instructions>`).join("\n\n");
  const all = render(files);
  const start = section.indexOf(all);
  const head = section.slice(0, start), tail = section.slice(start + all.length);
  const globals = files.filter(({ path }) => resolve(path).startsWith(resolve(agentDir) + sep));
  return start > 0 && globals.length && /^<project_context>\n[^\n]*\n\n$/.test(head) && tail === "\n</project_context>"
    ? head + render(globals) + tail : "";
}

/** Effective system sections and tools, without text that varies by project or launch. */
export function contextParts(messages: Messages, agentDir: string, { files, forced, filter }: Source): Parts | undefined {
  const system = getCurrentSystemMessage(filter(messages as StartupMessage[]) as Messages);
  if (!system) return;
  const sections = { ...system.sections };
  if (sections.project_context) {
    // Split the original text, then apply the preset's exclusions to what remains.
    const split = (messages as StartupMessage[]).map(message => message.role === "system" && message.sections?.project_context
      ? { ...message, sections: { ...message.sections, project_context: globalInstructions(message.sections.project_context, files, agentDir) } } : message);
    sections.project_context = getCurrentSystemMessage(filter(split) as Messages)?.sections?.project_context ?? "";
  }
  const parts: [string, string][] = [];
  const add = (name: string, raw: string) => {
    const text = raw.replace(temporary, "$1*").replace(/\b\d+s left\b/g, "*s left").trim();
    if (text) parts.push([name, text]);
  };
  // Section names have no spaces, so these keys cannot collide.
  add("base prompt", forced ?? system.content as string);
  for (const [name, text] of Object.entries(forced === undefined ? sections : {})) {
    if (text && name !== "cwd") add(name, text);
  }
  for (const { name, description, parameters } of system.toolsAdded ?? []) {
    add(`tool:${name}`, `${description}\n${JSON.stringify(parameters, null, 2)}`);
  }
  return Object.fromEntries(parts);
}

// Lines present more often on one side. A pure reorder leaves both lists empty.
function extraLines(text = "", other = "") {
  const counts = new Map<string, number>();
  for (const line of other.split("\n")) counts.set(line, (counts.get(line) ?? 0) + 1);
  return text.split("\n").filter(line => {
    const left = counts.get(line) ?? 0;
    if (left) counts.set(line, left - 1);
    return !left && line.trim();
  });
}

export function changedParts(before: Parts, after: Parts): Change[] {
  const text = (parts: Parts, part: string) => Object.hasOwn(parts, part) ? parts[part] : undefined;
  const changes = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(part => text(before, part) !== text(after, part))
    .map(part => ({ part, added: extraLines(text(after, part), text(before, part)), removed: extraLines(text(before, part), text(after, part)) }));
  const shared = (parts: Parts, other: Parts) => Object.keys(parts).filter(part => Object.hasOwn(other, part));
  const [from, to] = [shared(before, after), shared(after, before)];
  if (from.some((part, index) => part !== to[index])) changes.push({ part: "part order", added: to, removed: from });
  return changes;
}

/** Save a change when this model, preset and mode last recorded different context. */
export async function logChange(directory: string, origin: Origin, context: Parts) {
  const { model, preset, mode } = origin;
  const id = createHash("sha256").update(JSON.stringify([model, preset, mode])).digest("hex").slice(0, 16);
  const folder = join(directory, id);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const temp = join(folder, `${randomUUID()}.tmp`);
  try {
    // Linking a complete file to the next number is atomic. Parallel sessions that
    // lose the race compare again, so a shared change is saved once without locks.
    for (;;) {
      const last = Math.max(0, ...(await readdir(folder)).filter(name => /^\d+\.json$/.test(name)).map(name => parseInt(name)));
      const path = (number: number) => join(folder, `${String(number).padStart(6, "0")}.json`);
      const before: Parts | undefined = last ? JSON.parse(await readFile(path(last), "utf8")).context : undefined;
      const changes = changedParts(before ?? {}, context);
      if (before && !changes.length) return;
      const entry = { time: new Date().toISOString(), event: before ? "changed" : "first", ...origin, changes, context };
      await writeFile(temp, JSON.stringify(entry, null, 2) + "\n", { mode: 0o600 });
      try { return await link(temp, path(last + 1)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
  } finally { await rm(temp, { force: true }); }
}

/** Check a session's first request, then only when its own context or model changes. */
export function contextHistory(agentDir: string) {
  let previous: string | undefined;
  return async (messages: Messages, origin: Origin, source: Source) => {
    const parts = contextParts(messages, agentDir, source);
    const current = JSON.stringify([origin.session, origin.model, origin.preset, parts]);
    if (!parts || current === previous) return;
    await logChange(join(agentDir, "context-log"), origin, parts);
    previous = current;
  };
}
