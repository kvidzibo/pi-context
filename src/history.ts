import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import type { StartupMessage } from "./startup.ts";

type Messages = Parameters<typeof getCurrentSystemMessage>[0];
type Parts = Record<string, string>;
export interface Origin { model: string; preset: string; mode: string; variant?: string; session: string; cwd: string }
/** What the transcript doesn't expose: loaded instruction files, any forced prompt and the preset's filter. */
export interface Source {
  files: { path: string; content: string }[];
  forced?: string;
  filter<T extends StartupMessage>(messages: T[]): T[];
}
export interface Change { part: string; added: string[]; removed: string[] }

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Names directly inside a temporary directory usually change on every launch, whatever
// their format. Some extensions use /tmp even when TMPDIR points elsewhere.
// A flag can be attached (-I/tmp/x), but project/tmp/x is another directory. JSON doubles backslashes.
const root = tmpdir().split(/[\\/]+/).map(escape).join("[\\\\/]+");
const temporary = new RegExp(`(?<=^|[^\\w.~*})-]|(?<!\\S)-[A-Za-z])((?:${root}|/tmp)[\\\\/]+)[\\w.*-]+`, "g");
const stable = (text: string) => text.replace(temporary, "$1*").replace(/\b\d+s left at start\b/g, "*s left at start").trim();

const isGlobal = (path: string, agentDir: string) => resolve(path).startsWith(resolve(agentDir) + sep);

const hasFile = (text: string, matches: (path: string) => boolean) =>
  [...text.matchAll(/<project_instructions path="([^"]+)">/g)].some(([, path]) => matches(path));

// Files can quote these tags, so only Pi's exact rendering is split. A section
// rewritten by another extension is dropped rather than guessed at.
function globalInstructions(section: string, files: Source["files"], agentDir: string) {
  const render = (list: Source["files"]) => list.map(({ path, content }) =>
    `<project_instructions path="${path}">\n${content}\n</project_instructions>`).join("\n\n");
  const all = render(files);
  const start = section.indexOf(all);
  const head = section.slice(0, start), tail = section.slice(start + all.length);
  const globals = files.filter(({ path }) => isGlobal(path, agentDir));
  return start > 0 && globals.length && head === "<project_context>\nProject-specific instructions and guidelines:\n\n" && tail === "\n</project_context>"
    ? head + render(globals) + tail : "";
}

/** Effective system sections and tools, without text that varies by project or launch. */
export function contextParts(messages: Messages, agentDir: string, { files, forced, filter }: Source): Parts | undefined {
  const system = getCurrentSystemMessage(filter(messages as StartupMessage[]) as Messages);
  if (!system) return;
  const sections = { ...system.sections };
  const original = getCurrentSystemMessage(messages)?.sections?.project_context;
  if (sections.project_context && original) {
    const project_context = globalInstructions(original, files, agentDir);
    const sent = sections.project_context;
    // Exclusions can match the shorter text by accident. Reapply them only if they changed the
    // original, and never let them drop global files that were sent.
    const filtered = sent === original ? project_context
      : filter([{ role: "system", content: "", sections: { project_context } }])[0].sections?.project_context;
    sections.project_context = filtered || (hasFile(sent, path => isGlobal(path, agentDir)) ? project_context : "");
  }
  // Pi sends sections. A prompt rendered as plain text can't be split reliably.
  const rendered = hasFile(system.content as string, path => !isGlobal(path, agentDir));
  const parts: [string, string][] = [];
  const add = (name: string, raw: string) => {
    const text = stable(raw);
    if (text) parts.push([name, text]);
  };
  // Section names have no spaces, so these keys cannot collide.
  add("base prompt", forced ?? (rendered ? "" : system.content as string));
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

function historyKey({ model, preset, mode, variant }: Origin) {
  // Keep existing folders for launches without a variant.
  return variant ? [model, preset, mode, variant] : [model, preset, mode];
}

/** Save a change when this history last recorded different context. */
export async function logChange(directory: string, origin: Origin, context: Parts) {
  const id = createHash("sha256").update(JSON.stringify(historyKey(origin))).digest("hex").slice(0, 16);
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
      // Older files can hold names that are masked now.
      const known = Object.fromEntries(Object.entries(before ?? {}).map(([part, text]) => [part, stable(text)]));
      const changes = changedParts(known, context);
      if (before && !changes.length) return;
      const entry = { time: new Date().toISOString(), event: before ? "changed" : "first", ...origin, changes, context };
      await writeFile(temp, JSON.stringify(entry, null, 2) + "\n", { mode: 0o600 });
      try { return await link(temp, path(last + 1)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
  } finally { await rm(temp, { force: true }); }
}

/** Check a session's first request, then only when its context or history key changes. */
export function contextHistory(agentDir: string) {
  let previous: string | undefined;
  return async (messages: Messages, origin: Origin, source: Source) => {
    const parts = contextParts(messages, agentDir, source);
    const current = JSON.stringify([origin.session, historyKey(origin), parts]);
    if (!parts || current === previous) return;
    await logChange(join(agentDir, "context-log"), origin, parts);
    previous = current;
  };
}
