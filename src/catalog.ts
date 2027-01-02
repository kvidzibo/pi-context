import { loadBundles, uniqueName } from "./bundles.ts";
import { inDeletedFile, retiredBundles } from "./instructions.ts";
import { customize, resolveLink, stored, storedOverrideKey } from "./links.ts";
import { defaultPreset, describeInvalid, describeUnsupported, loadPreferences, savePreferences, type BundleModels, type LinkedPreset, type Override, type Preset,
  type StoredPreset, type UnsupportedPreset } from "./preferences.ts";
import { reason } from "./profile.ts";
import { emptyToolSummary, exclusionKey, textBranch } from "./startup.ts";

// Minimal used to exclude whole tool lists. Keep explicitly restored rows visible
// when upgrading a linked copy. Existing per-row choices take precedence.
function restoreToolRows(local: LinkedPreset, base: Preset) {
  const { link } = local;
  if (link.bundle !== "minimal") return local;
  const off = new Set(base.disabled.map(exclusionKey));
  const known = new Set(link.overrides.map(storedOverrideKey));
  const overrides: Override[] = [];
  let changed = false;
  for (const o of link.overrides) {
    const text = o.kind === "exclusion" && !o.value && o.entry.source === "section:tools" && o.entry.count === 1
      ? o.entry.text : "";
    const summary = text.startsWith("<tools>\n") && textBranch(text).children[0];
    if (!summary || summary.raw !== text || !emptyToolSummary(summary, off)) {
      overrides.push(o);
      continue;
    }
    changed = true;
    for (const { exclusion: entry } of summary.children) {
      const restore: Override = { kind: "exclusion", value: false, entry };
      const key = storedOverrideKey(restore);
      if (!known.has(key)) overrides.push(restore);
      known.add(key);
    }
  }
  return changed ? { ...local, link: { ...link, overrides } } : local;
}

type Report = (message: string, unsupported?: UnsupportedPreset[]) => void;

/** Fails on any catalog problem, except unsupported presets that a request by name or assignment doesn't use. */
export function unlessUnused(name?: string, model = ""): Report {
  return (message, unsupported) => {
    if (!unsupported || unsupported.some(p => p.name === name || (name === "Default" && p.models.includes(model)))) throw new Error(message);
  };
}

// Launchers read saved assignments afresh, without changing the interactive
// session or its draft. Only the editor may recover from an invalid catalog.
export async function readCatalog(settingsPath: string, agentDir: string,
  report: Report = message => { throw new Error(message); },
  notify?: (name: string, pending: ReturnType<typeof resolveLink>["pending"]) => void) {
  const config = await loadPreferences(settingsPath);
  const custom = config.presets ?? [];
  const named = [...custom, ...config.unsupportedPresets ?? []];
  let presets: Preset[] = custom.filter(p => "agents" in p);
  let bundles = new Map<string, string>();
  let legacy: Catalog["legacy"];
  let saveError: string | undefined;
  try {
    const shipped = loadBundles(agentDir, named);
    bundles = new Map(shipped.map(({ id, preset }) => [preset.name, id]));
    const resolved: Preset[] = [];
    for (const p of custom) {
      if ("agents" in p) { resolved.push(p); continue; }
      const base = shipped.find(b => b.id === p.link.bundle);
      // Without this, the override would silently turn its rule off.
      const deleted = p.link.overrides.some(o => o.kind === "rule" && o.value && inDeletedFile(o.value));
      if (!deleted && !base && Object.hasOwn(retiredBundles, p.link.bundle)) {
        legacy ??= structuredClone({ previous: custom, previousBundles: config.bundledModels ?? {} });
        const { link, ...independent } = resolveLink(p, { ...defaultPreset(), ...retiredBundles[p.link.bundle] }).preset;
        resolved.push(independent);
        continue;
      }
      if (deleted || !base) {
        saveError = `Missing bundle for ${p.name}. Run /reload or update pi-context before saving presets.`;
        report(saveError, [p]);
        continue;
      }
      const linked = restoreToolRows(p, base.preset);
      if (linked !== p) legacy ??= structuredClone({ previous: custom, previousBundles: config.bundledModels ?? {} });
      const { preset, pending } = resolveLink(linked, base.preset);
      if (pending.length) notify?.(p.name, pending);
      resolved.push(preset);
    }
    if ((config.invalidPresets === undefined || config.unsupportedPresets) && config.bundledModels) {
      // Existing assignments already run today's automation. Pin that approval
      // on the copy, and compare against the pre-migration file on first save.
      const names = new Set(named.map(p => p.name.toLowerCase()));
      const copies = [];
      for (const [id, models] of Object.entries(config.bundledModels)) {
        if (shipped.some(b => b.id === id)) continue;
        const name = uniqueName(id, names);
        report(`Missing bundle for ${name}.`, [{ name, models }]);
      }
      for (const { id, preset } of shipped) {
        const models = config.bundledModels[id];
        if (!models?.length) continue;
        const copy = customize(preset, id, uniqueName(id, names));
        copy.models = [...models];
        copies.push(copy);
      }
      legacy ??= structuredClone({ previous: resolved.map(stored), previousBundles: config.bundledModels });
      resolved.push(...copies);
    }
    presets = [...resolved, ...shipped.map(b => b.preset)];
  } catch (error) {
    // Keep independent presets usable, but never replace links omitted by the fallback.
    const message = `Bundled presets unavailable: ${reason(error)}`;
    if (presets.length !== custom.length) saveError = message;
    report(message);
  }
  if (config.unsupportedPresets) {
    saveError = describeUnsupported(config.unsupportedPresets, settingsPath);
    report(saveError, config.unsupportedPresets);
  } else if (config.invalidPresets !== undefined) report(describeInvalid(config.invalidPresets) + " in " + settingsPath + ". Using Default until repaired.");
  if (config.invalidBundledModels !== undefined) report("Unknown or invalid bundled assignments in " + settingsPath + ". Using local presets only.");
  // Retire obsolete non-model assignments only on a deliberate catalog save.
  // Keep the unmodified snapshot for concurrent-edit checks, including linked copies.
  if (presets.some(p => p.models.some(key => key.startsWith("/agent/")))) {
    legacy ??= structuredClone({ previous: presets.filter(p => !bundles.has(p.name)).map(stored), previousBundles: {} });
    for (const p of presets) p.models = p.models.filter(key => !key.startsWith("/agent/"));
  }
  return { presets, bundles, legacy, saveError, footer: config.footer };
}

// Only saved copies can launch. Template display names can change with local collisions.
export function localPresets({ presets, bundles }: Catalog) {
  return presets.filter(p => !bundles.has(p.name));
}

export function launchPreset(locals: Preset[], name: string, model: string) {
  if (name === "Default") return locals.find(p => p.models.includes(model));
  if (typeof name !== "string" || !name) throw new Error("Expected a saved preset name or Default.");
  return namedPreset(locals, name, copyFirst);
}

export function presetNames(presets: Preset[]) {
  return ["Default", ...presets.map(p => p.name)];
}

export const copyFirst = " To use a bundled preset, first copy it in /pi-context.";

export function namedPreset(presets: Preset[], name: string, hint = "") {
  if (name === "Default") return undefined;
  const preset = presets.find(p => p.name === name);
  if (!preset) throw new Error(`Unknown preset: ${name}. Available: ${presetNames(presets).join(", ")}.${hint}`);
  return preset;
}

export type Catalog = {
  presets: Preset[];
  bundles: Map<string, string>;
  legacy?: { previous: StoredPreset[]; previousBundles: BundleModels };
  saveError?: string;
};

export async function saveCatalog(settingsPath: string, { presets, bundles, legacy, saveError }: Catalog, next: Preset[]) {
  // A migration snapshot can match the file even when the editor skipped a link.
  if (saveError) throw new Error(saveError);
  const isBundled = (p: Preset) => bundles.has(p.name);
  const local = (list: Preset[]) => list.filter(p => !isBundled(p));
  if (next.some(p => isBundled(p) && p.models.length)) throw new Error("Cannot assign a bundled preset directly. Create a local copy.");
  await savePreferences(settingsPath, [], undefined, {
    ...(legacy ?? { previous: local(presets).map(stored) }), next: local(next).map(stored),
  });
  return [...local(next), ...next.filter(isBundled)];
}
