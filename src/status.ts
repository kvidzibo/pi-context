import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { terminalSafe } from "./capture.ts";
import { localPresets, readCatalog } from "./catalog.ts";
import { overrideLabel, settings } from "./links.ts";
import { entryNumbers, entryPath, logDirectory } from "./log-files.ts";
import { defaultPreset, type Override, type Preset } from "./preferences.ts";

/** Linked copies store their overrides. For other presets, list what differs from Default. */
function overrides(p: Preset): Override[] {
  if (p.link) return p.link.overrides;
  const base = settings(defaultPreset());
  return [...settings(p)].filter(([key, o]) => !isDeepStrictEqual(o, base.get(key))).map(([, o]) => o);
}

/** Exclusions and descriptions hold prompt text, so only their identity and state are kept. */
function withoutText(o: Override) {
  switch (o.kind) {
    case "exclusion": return { kind: o.kind, source: o.entry.source, value: o.value };
    case "description": return { kind: o.kind, name: o.name, source: o.source, value: o.value !== null };
    default: return o;
  }
}

function describe(o: Override) {
  switch (o.kind) {
    // The usual label quotes the excluded text.
    case "exclusion": return `Startup · ${o.entry.source}: ${o.value ? "excluded" : "included"}`;
    case "description": return `${overrideLabel(o)}: ${o.value === null ? "original" : "rewritten"}`;
    case "extension": return `${overrideLabel(o)}: ${o.value ? "off" : "on"}`;
    case "compactParameters": return `${overrideLabel(o)}: ${o.value ? "on" : "off"}`;
    case "rule": return `${overrideLabel(o)}: ${o.value ?? "off"}`;
    case "rules": return `${overrideLabel(o)}: ${Array.isArray(o.value) ? o.value.join(", ") || "none" : o.value}`;
    case "allowedExtensions": return `${overrideLabel(o)}: ${o.value ? o.value.join(", ") || "none" : "off"}`;
    case "launchTools": return `${overrideLabel(o)}: ${o.value?.join(", ") ?? "Pi defaults"}`;
    default: return `${overrideLabel(o)}: ${o.value ?? "off"}`;
  }
}

async function lastLogged(agentDir: string, warnings: string[]) {
  const directory = logDirectory(agentDir);
  const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const entries = [];
  for (const name of names.filter(name => /^[\da-f]{16}$/.test(name))) {
    const folder = join(directory, name);
    try {
      const number = (await entryNumbers(folder)).at(-1);
      if (number === undefined) continue;
      const { time, model, preset, mode, variant, context } = JSON.parse(await readFile(entryPath(folder, number), "utf8"));
      const characters = Object.values(context as Record<string, string>).reduce((sum, text) => sum + text.length, 0);
      if (![time, model, preset, mode].every(value => typeof value === "string") || !Number.isSafeInteger(characters)) throw new Error();
      entries.push({ time: time as string, model: model as string, preset: preset as string, mode: mode as string,
        ...(typeof variant === "string" && { variant }), characters, tokens: Math.ceil(characters / 4) });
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
