import { loadBundles } from "./bundles.ts";
import { resolveLink, stored } from "./links.ts";
import { loadPreferences, savePreferences, type Preset } from "./preferences.ts";

// Launchers read saved assignments afresh, without changing the interactive
// session or its draft. Only the editor may recover from an invalid catalog.
export async function readCatalog(settingsPath: string, agentDir: string,
  report: (message: string) => void = message => { throw new Error(message); },
  notify?: (name: string, pending: ReturnType<typeof resolveLink>["pending"]) => void) {
  const config = await loadPreferences(settingsPath);
  const custom = config.presets ?? [];
  let presets: Preset[] = custom.filter(p => "agents" in p);
  let bundles = new Map<string, string>();
  try {
    const shipped = loadBundles(agentDir, custom, config.invalidPresets === undefined ? config.bundledModels : undefined);
    bundles = new Map(shipped.map(({ id, preset }) => [preset.name, id]));
    const resolved: Preset[] = [];
    for (const p of custom) {
      if ("agents" in p) { resolved.push(p); continue; }
      const base = shipped.find(b => b.id === p.link.bundle);
      if (!base) {
        report(`Missing bundle for ${p.name}. Check your pi-context version before saving presets.`);
        continue;
      }
      const { preset, pending } = resolveLink(p, base.preset);
      if (pending.length) notify?.(p.name, pending);
      resolved.push(preset);
    }
    presets = [...resolved, ...shipped.map(b => b.preset)];
  } catch (error) {
    // A broken installation must not disable unrelated local presets. The settings
    // conflict check still protects assignments to unavailable bundles on save.
    report(`Bundled presets unavailable: ${error}`);
  }
  if (config.invalidPresets !== undefined) report("Invalid presets in " + settingsPath + ". Using Default until repaired.");
  if (config.invalidBundledModels !== undefined) report("Unknown or invalid bundled assignments in " + settingsPath + ". Using local presets only.");
  return { presets, bundles, footer: config.footer };
}

export function presetNames(presets: Preset[]) {
  return ["Default", ...presets.map(p => p.name)];
}

export function namedPreset(presets: Preset[], name: string) {
  if (name === "Default") return undefined;
  const preset = presets.find(p => p.name === name);
  if (!preset) throw new Error("Unknown preset: " + name + ". Use /pi-context export to choose one.");
  return preset;
}

export type Catalog = { presets: Preset[]; bundles: Map<string, string> };

export async function saveCatalog(settingsPath: string, { presets, bundles }: Catalog, next: Preset[]) {
  const isBundled = (p: Preset) => bundles.has(p.name);
  const local = (list: Preset[]) => list.filter(p => !isBundled(p));
  const assignments = (list: Preset[]) => Object.fromEntries(list.filter(p => isBundled(p) && p.models.length)
    .map(p => [bundles.get(p.name)!, p.models]));
  await savePreferences(settingsPath, [], undefined, { previous: local(presets).map(stored), next: local(next).map(stored),
    previousBundles: assignments(presets), nextBundles: assignments(next) });
  return [...local(next), ...next.filter(isBundled)];
}
