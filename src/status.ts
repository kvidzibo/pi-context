import { readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { compactAtValue } from "./compact-at.ts";
import { terminalSafe } from "./capture.ts";
import { localPresets, readCatalog } from "./catalog.ts";
import { charsPerToken, toTokens } from "./estimate.ts";
import { overrideLabel, settings } from "./links.ts";
import { entryNumbers, entryPath, logDirectory } from "./log-files.ts";
import { defaultPreset, type Override, type Preset } from "./preferences.ts";

/** Independent presets can also hold launch settings that linked copies always inherit. */
type Entry = Override | { kind: "launchExtensions"; value: string } | { kind: "tags"; value: string[] };

/** Linked copies store their overrides. For other presets, list what differs from Default. */
function overrides(p: Preset): Entry[] {
  // An allowlist replaces the denylist, so stored extension overrides have no effect.
  if (p.link) return p.link.overrides.filter(o => o.kind !== "extension" || p.allowedExtensions === undefined);
  const base = settings(defaultPreset());
  const entries: Entry[] = [...settings(p)].filter(([key, o]) => !isDeepStrictEqual(o, base.get(key))).map(([, o]) => o);
  if (p.launchExtensions) entries.push({ kind: "launchExtensions", value: p.launchExtensions });
  if (p.tags?.length) entries.push({ kind: "tags", value: p.tags });
  return entries;
}

/** Keeps identity and state only. Other fields, including unknown ones in the file, can hold prompt text. */
function withoutText(o: Entry) {
  switch (o.kind) {
    case "exclusion": return { kind: o.kind, source: o.entry.source, value: o.value };
    case "description": return { kind: o.kind, name: o.name, source: o.source, value: o.value !== null };
    case "rule": return { kind: o.kind, id: o.id, value: o.value };
    case "extension": return { kind: o.kind, path: o.path, value: o.value };
    default: return { kind: o.kind, value: o.value };
  }
}

function describe(o: Entry) {
  switch (o.kind) {
    case "launchExtensions": return `Launch extensions: ${o.value}`;
    case "tags": return `Tags: ${o.value.join(", ")}`;
    // The usual label quotes the excluded text.
    case "exclusion": return `Startup · ${o.entry.source}: ${o.value ? "excluded" : "included"}`;
    case "description": return `${overrideLabel(o)}: ${o.value === null ? "original" : "rewritten"}`;
    case "extension": return `${overrideLabel(o)}: ${o.value ? "off" : "on"}`;
    case "compactAt": return `${overrideLabel(o)}: ${compactAtValue(o.value)}`;
    case "compactParameters": return `${overrideLabel(o)}: ${o.value ? "on" : "off"}`;
    case "rule": return `${overrideLabel(o)}: ${o.value ?? "off"}`;
    case "rules": return `${overrideLabel(o)}: ${Array.isArray(o.value) ? o.value.join(", ") || "none" : o.value}`;
    case "allowedExtensions": return `${overrideLabel(o)}: ${o.value ? o.value.join(", ") || "none" : "off"}`;
    case "launchTools": return `${overrideLabel(o)}: ${o.value?.join(", ") ?? "Pi defaults"}`;
    default: return `${overrideLabel(o)}: ${o.value ?? "off"}`;
  }
}

/** History folders in this agent directory's log, including old logs that were not moved or were set aside. */
async function historyFolders(agentDir: string, warnings: string[]) {
  const list = async (path: string) => {
    try { return (await readdir(path)).map(name => join(path, name)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnings.push(`Unreadable context log in ${path}`);
      return [];
    }
  };
  const directory = logDirectory(agentDir);
  const logs = (await list(dirname(directory))).filter(path =>
    path === directory || path.startsWith(directory + "-") && /^[\da-f]{8}$/.test(path.slice(directory.length + 1)));
  // Usually a link to the new log, so each log is read once.
  const old = join(agentDir, "context-log");
  const paths = new Set(await Promise.all([...logs, old].map(path => realpath(path).catch(() => path))));
  return (await Promise.all([...paths].map(list))).flat().filter(path => /^[\da-f]{16}$/.test(basename(path)));
}

async function lastLogged(agentDir: string, warnings: string[]) {
  const entries = [];
  for (const folder of await historyFolders(agentDir, warnings)) {
    try {
      const number = (await entryNumbers(folder)).at(-1);
      if (number === undefined) continue;
      const { time, model, preset, mode, variant, context } = JSON.parse(await readFile(entryPath(folder, number), "utf8"));
      if (Object.prototype.toString.call(context) !== "[object Object]") throw new Error();
      const texts: unknown[] = Object.values(context);
      if (![model, preset, mode, ...texts].every(value => typeof value === "string") || new Date(time).toISOString() !== time) throw new Error();
      const characters = (texts as string[]).reduce((sum, text) => sum + text.length, 0);
      entries.push({ time: time as string, model: model as string, preset: preset as string, mode: mode as string,
        ...(typeof variant === "string" && { variant }), characters, tokens: toTokens(characters, charsPerToken(model)) });
    } catch {
      // Parse errors can quote the file, which holds instruction text.
      warnings.push(`Unreadable context log in ${folder}`);
    }
  }
  return entries.sort((a, b) => a.time < b.time ? 1 : -1)[0] ?? null;
}

export async function status(args: string[]) {
  const { values: { json } } = parseArgs({ args, options: { json: { type: "boolean" } } });
  const agentDir = getAgentDir();
  const path = join(agentDir, "context-settings.json");
  const warnings: string[] = [];
  const catalog = await readCatalog(path, agentDir, message => { warnings.push(message); }).catch(error => {
    // Parse errors can quote the file, which holds excluded and rewritten text.
    throw error instanceof SyntaxError ? new Error(`Invalid JSON in ${path}`) : error;
  });
  // Still show what is readable, but let scripts notice rejected settings.
  if (warnings.length) process.exitCode = 1;
  const presets = localPresets(catalog).map(p => ({ name: p.name, bundle: p.link?.bundle ?? null, models: p.models, overrides: overrides(p) }));
  const bundles = [...catalog.bundles].map(([name, id]) => ({ id, name }));
  const last = await lastLogged(agentDir, warnings);
  if (json) {
    return JSON.stringify({ settings: path, presets: presets.map(p => ({ ...p, overrides: p.overrides.map(withoutText) })),
      bundles, lastLogged: last, warnings }, null, 2);
  }

  const lines = [`Settings: ${path}`, "", "Presets"];
  if (!presets.length) lines.push("  none");
  for (const p of presets) {
    lines.push(`  ${p.name}${p.bundle ? ` (linked to ${p.bundle})` : ""}`, `    Models: ${p.models.join(", ") || "none"}`);
    const counts = new Map<string, number>();
    for (const o of p.overrides) counts.set(describe(o), (counts.get(describe(o)) ?? 0) + 1);
    lines.push(`    Overrides:${counts.size ? "" : " none"}`);
    for (const [text, count] of counts) lines.push(`      ${text}${count > 1 ? ` (${count})` : ""}`);
  }
  lines.push("", "Bundles", ...bundles.map(({ id, name }) => `  ${id}: ${name}`), "", "Last logged context");
  if (last) {
    lines.push(`  ≈ ${last.tokens} tokens (${last.characters} characters)`,
      `  ${last.time} · ${last.model} · ${last.preset} · ${[last.mode, last.variant].filter(Boolean).join(" · ")}`);
  } else lines.push("  none");
  if (warnings.length) lines.push("", "Warnings", ...warnings.map(text => `  ${text}`));
  return lines.map(terminalSafe).join("\n");
}
