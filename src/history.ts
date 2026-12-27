import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";

type Messages = Parameters<typeof getCurrentSystemMessage>[0];
type Parts = Record<string, string>;
export interface Origin { model: string; preset: string; mode: string; session: string; cwd: string }
/** Prompt inputs the transcript doesn't expose: loaded instruction files and any forced prompt. */
export interface Source { files: { path: string; content: string }[]; forced?: string }
export interface Change { part: string; added: string[]; removed: string[] }

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// mkdtemp suffixes and remaining budgets differ on every launch.
const temporary = new RegExp(`(${escape(tmpdir() + sep)}[\\w.-]*-)[A-Za-z0-9]{6}(?![\\w-])`, "g");

/** Effective system sections and tools, without text that varies by project or launch. */
export function contextParts(messages: Messages, agentDir: string, { files, forced }: Source): Parts | undefined {
  const system = getCurrentSystemMessage(messages);
  if (!system) return;
  const parts: [string, string][] = [];
  const isGlobal = ({ path }: Source["files"][number]) => resolve(path).startsWith(resolve(agentDir) + sep);
  const globals = files.filter(isGlobal).map(({ path, content }) =>
    `<project_instructions path="${path}">\n${content}\n</project_instructions>`);
  const project = files.filter(file => !isGlobal(file)).map(({ path }) => `<project_instructions path="${path}">\n`);
  // Pi puts global instructions first. Cut from the first project file after them to the
  // last closing tag: files can quote these tags without leaking or hiding other text.
  const withoutProject = (text: string) => {
    const after = Math.max(0, ...globals.map(block => text.indexOf(block) < 0 ? 0 : text.indexOf(block) + block.length));
    const starts = project.map(tag => text.indexOf(tag, after)).filter(at => at >= 0);
    const close = "</project_instructions>";
    const end = text.lastIndexOf(close);
    return starts.length ? text.slice(0, Math.min(...starts)) + (end < 0 ? "" : text.slice(end + close.length).trimStart()) : text;
  };
  const add = (name: string, raw: string) => {
    let text = name === "project_context" || name === "base prompt" ? withoutProject(raw) : raw;
    text = text.replace(/<cwd>\n[^\n]*\n<\/cwd>\s*/g, "");
    if (name === "project_context" && !text.includes("<project_instructions ")) return;
    text = text.replace(temporary, "$1*").replace(/\b\d+s left\b/g, "*s left").trim();
    if (text) parts.push([name, text]);
  };
  // Section names have no spaces, so these keys cannot collide.
  add("base prompt", forced ?? system.content as string);
  for (const [name, text] of Object.entries(forced === undefined ? system.sections ?? {} : {})) {
    if (text) add(name, text);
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
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(part => text(before, part) !== text(after, part))
    .map(part => ({ part, added: extraLines(text(after, part), text(before, part)), removed: extraLines(text(before, part), text(after, part)) }));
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
