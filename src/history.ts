import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";

type Messages = Parameters<typeof getCurrentSystemMessage>[0];
type Parts = Record<string, string>;
export interface Origin { model: string; preset: string; mode: string; session: string; cwd: string }
/** Prompt inputs the transcript doesn't expose: loaded instruction files and any forced prompt. */
export interface Source { files: string[]; forced?: string }
export interface Change { part: string; added: string[]; removed: string[] }

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// mkdtemp suffixes and remaining budgets differ on every launch.
const temporary = new RegExp(`(${escape(tmpdir() + sep)}[\\w.-]*-)[A-Za-z0-9]{6}(?![\\w-])`, "g");

/** Effective system sections and tools, without text that varies by project or launch. */
export function contextParts(messages: Messages, agentDir: string, { files, forced }: Source): Parts | undefined {
  const system = getCurrentSystemMessage(messages);
  if (!system) return;
  const parts: Parts = {};
  // Pi puts global instructions first. Cut from the first loaded project file to the
  // last closing tag: files can quote these tags without leaking or hiding other text.
  const project = files.filter(path => !resolve(path).startsWith(resolve(agentDir) + sep)).map(escape).join("|");
  const wrappers = project && new RegExp(`<project_instructions path="(?:${project})">\\n[\\s\\S]*</project_instructions>\\s*`);
  const add = (name: string, raw: string) => {
    let text = (wrappers ? raw.replace(wrappers, "") : raw).replace(/<cwd>\n[^\n]*\n<\/cwd>\s*/g, "");
    if (name === "project_context" && !text.includes("<project_instructions ")) return;
    text = text.replace(temporary, "$1*").replace(/\b\d+s left\b/g, "*s left").trim();
    if (text) parts[name] = text;
  };
  // Section names have no spaces, so these keys cannot collide.
  add("base prompt", forced ?? system.content as string);
  for (const [name, text] of Object.entries(forced === undefined ? system.sections ?? {} : {})) {
    if (text) add(name, text);
  }
  for (const { name, description, parameters } of system.toolsAdded ?? []) {
    add(`tool:${name}`, `${description}\n${JSON.stringify(parameters, null, 2)}`);
  }
  return parts;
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

const ignore = (code: string) => (error: NodeJS.ErrnoException) => { if (error.code !== code) throw error; };

function running(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

// Parallel workers often start together after an edit. Only one should log it.
async function locked(path: string, run: () => Promise<void>) {
  const owner = `${process.pid}-${randomUUID()}`;
  const own = `${path}.${owner}`;
  await writeFile(own, owner, { mode: 0o600 });
  try {
    for (let attempt = 0; ; attempt++) {
      // Linking publishes the lock together with its owner.
      try { await link(own, path); break; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt === 80) throw error; }
      const holder = await readFile(path, "utf8").catch(ignore("ENOENT"));
      if (holder && !running(parseInt(holder))) await release(path, holder);
      else await delay(25);
    }
    try { await run(); } finally { await rm(path, { force: true }); }
  } finally { await rm(own, { force: true }); }
}

// Claim a crashed owner's exact lock first, so nobody removes its successor's.
async function release(path: string, holder: string) {
  const claim = `${path}.${holder}.claim`;
  try { await writeFile(claim, String(process.pid), { flag: "wx", mode: 0o600 }); }
  catch (error) {
    ignore("EEXIST")(error as NodeJS.ErrnoException);
    const claimant = await readFile(claim, "utf8").catch(ignore("ENOENT"));
    if (claimant && !running(parseInt(claimant))) await rm(claim, { force: true });
    return delay(25);
  }
  try {
    if (await readFile(path, "utf8").catch(ignore("ENOENT")) === holder) {
      await rm(path);
      await rm(`${path}.${holder}`, { force: true });
    }
  } finally { await rm(claim, { force: true }); }
}

/** Append a change when this model, preset and mode last ran with different context. */
export async function logChange(directory: string, origin: Origin, parts: Parts) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const { model, preset, mode } = origin;
  const id = createHash("sha256").update(JSON.stringify([model, preset, mode])).digest("hex").slice(0, 16);
  const latest = join(directory, `${id}.json`);
  await locked(join(directory, "lock"), async () => {
    const before: Parts | undefined = await readFile(latest, "utf8").then(JSON.parse, ignore("ENOENT"));
    const changes = changedParts(before ?? {}, parts);
    if (before && !changes.length) return;
    const entry = { time: new Date().toISOString(), event: before ? "changed" : "first", ...origin, changes };
    const temp = `${latest}.${randomUUID()}.tmp`;
    const file = await open(join(directory, "changes.jsonl"), "a", 0o600);
    try {
      // Write the larger file first, and undo a partial line: retries must not duplicate or corrupt entries.
      await writeFile(temp, JSON.stringify(parts), { mode: 0o600 });
      const { size } = await file.stat();
      try {
        await file.appendFile(JSON.stringify(entry) + "\n");
        await rename(temp, latest);
      } catch (error) { await file.truncate(size); throw error; }
    } finally {
      await file.close();
      await rm(temp, { force: true });
    }
  });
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
