import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { globalProfile, validBundledRules } from "./instructions.ts";

export interface Exclusion {
  source: string;
  text: string;
  occurrence: number;
  count: number;
}

export interface DescriptionOverride {
  name: string;
  source: string;
  text: string;
}

export function validDescription(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(value);
}

export interface Preset {
  name: string;
  models: string[];
  disabled: Exclusion[];
  rules: "auto" | string[];
  descriptions?: DescriptionOverride[];
  codemode?: { maxOutputTokens: number };
  bundledRules?: string[];
  /** IDs that no longer show as New, including rules toggled back off. Absent on legacy presets. */
  knownBundledRules?: string[];
  /** "auto", "original", "off", a bundled profile ID, or a Markdown filename. */
  agents: string;
  disabledExtensions: string[];
}

export function defaultPreset(): Preset {
  return { name: "Default", models: [], rules: [], knownBundledRules: [], agents: "original", disabledExtensions: [], disabled: [] };
}

export function validName(name: unknown): name is string {
  return isEditor(name) && name.trim() === name && name.toLowerCase() !== "default";
}

export const bundleIds = ["minimal"];
export type BundleModels = Record<string, string[]>;

function unique(set: Set<string>, key: string) {
  if (set.has(key)) return false;
  set.add(key);
  return true;
}

function validAssignments(keys: unknown, models: Set<string>) {
  return Array.isArray(keys) && keys.every(m => isEditor(m) && m.includes("/") && unique(models, m));
}

function validBundles(value: unknown, models = new Set<string>()): value is BundleModels {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.entries(value).every(([id, keys]) =>
    bundleIds.includes(id) && validAssignments(keys, models));
}

export function validPresets(value: unknown, bundledModels: BundleModels = {}): value is Preset[] {
  const names = new Set<string>(), models = new Set<string>();
  const file = (v: unknown) => isEditor(v) && !/[\\/]/.test(v) && !v.startsWith(".") && v.endsWith(".md");
  return validBundles(bundledModels, models) && Array.isArray(value) && value.every(p =>
    p && validName(p.name) && unique(names, p.name.toLowerCase()) &&
    validAssignments(p.models, models) &&
    Array.isArray(p.disabled) && p.disabled.every(isExclusion) &&
    (p.rules === "auto" || (Array.isArray(p.rules) && p.rules.every(file))) &&
    (p.descriptions === undefined || validOverrides(p.descriptions)) &&
    (p.codemode === undefined || (Number.isSafeInteger(p.codemode?.maxOutputTokens) && p.codemode.maxOutputTokens > 0)) &&
    (p.bundledRules === undefined || validBundledRules(p.bundledRules)) &&
    (p.knownBundledRules === undefined || (Array.isArray(p.knownBundledRules) && p.knownBundledRules.every(isEditor))) &&
    (["auto", "original", "off"].includes(p.agents) || globalProfile(p.agents) !== undefined || file(p.agents)) &&
    Array.isArray(p.disabledExtensions) && p.disabledExtensions.every((v: unknown) => isEditor(v) && isAbsolute(v)));
}

function validOverrides(value: unknown): boolean {
  const seen = new Set<string>();
  return Array.isArray(value) && value.every(item => {
    if (!item || !isEditor(item.name) || !isEditor(item.source) || !validDescription(item.text)) return false;
    const id = JSON.stringify([item.name, item.source]);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

export interface Preferences {
  presets?: Preset[];
  bundledModels?: BundleModels;
  /** Opaque on purpose: unrelated writes must preserve malformed preset data. */
  invalidPresets?: unknown;
  invalidBundledModels?: unknown;
  version: 1;
  disabled: Exclusion[];
  /** Shell command that opens the capture directory; absent means the default. */
  editor?: string;
}

export const DEFAULT_EDITOR = "code";

export function isEditor(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !/[\x00-\x1f\x7f-\x9f]/.test(value);
}

export function isExclusion(value: unknown): value is Exclusion {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.source === "string" && item.source.length > 0 &&
    typeof item.text === "string" && item.text.length > 0 &&
    typeof item.occurrence === "number" && Number.isSafeInteger(item.occurrence) &&
    item.occurrence >= 0 &&
    typeof item.count === "number" && Number.isSafeInteger(item.count) &&
    item.count > 0 && item.occurrence < item.count
  );
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export async function loadPreferences(path: string): Promise<Preferences> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return { version: 1, disabled: [] };
    throw error;
  }
  const value: unknown = JSON.parse(text);
  if (
    typeof value !== "object" || value === null ||
    !("version" in value) || value.version !== 1 ||
    !("disabled" in value) || !Array.isArray(value.disabled) ||
    !value.disabled.every(isExclusion)
  ) {
    throw new Error(`Invalid preferences at ${path}`);
  }
  const presets = "presets" in value ? value.presets : undefined;
  const bundledModels = "bundledModels" in value ? value.bundledModels : undefined;
  const result: Preferences = { version: 1, disabled: value.disabled };
  if ("editor" in value && isEditor(value.editor)) result.editor = value.editor;
  if (presets !== undefined) {
    if (validPresets(presets)) result.presets = presets;
    else result.invalidPresets = presets;
  }
  // A newer install may know additional bundle IDs. Keep the whole assignment
  // block intact without allowing unknown or conflicting keys to shadow locals.
  if (bundledModels !== undefined) {
    const assigned = new Set(result.presets?.flatMap(p => p.models));
    if (validBundles(bundledModels, assigned)) {
      result.bundledModels = Object.fromEntries(Object.entries(bundledModels).filter(([, keys]) => keys.length));
    } else result.invalidBundledModels = bundledModels;
  }
  return result;
}

/** Merges exclusions into the file; `editor`, when given, replaces the saved editor command. */
export async function savePreferences(path: string, disabled: Exclusion[], editor?: string,
  change?: { previous: Preset[]; next: Preset[]; previousBundles?: BundleModels; nextBundles?: BundleModels }): Promise<void> {
  if (change) {
    change = structuredClone(change);
    if (!validPresets(change.next, change.nextBundles)) throw new Error("Invalid preset or duplicate name or assignment");
  }
  if (!Array.isArray(disabled) || !disabled.every(isExclusion)) {
    throw new Error("Invalid exclusions: refusing to save preferences");
  }
  if (editor !== undefined && !isEditor(editor)) throw new Error("Invalid editor command: refusing to save preferences");
  // Snapshot caller-owned values before yielding, preserving exact text.
  const additions = disabled.map(({ source, text, occurrence, count }) => ({ source, text, occurrence, count }));
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = `${path}.lock`;
  const lock = await open(lockPath, "wx", 0o600).catch((error: unknown) => {
    if (hasCode(error, "EEXIST")) {
      throw new Error(`Preferences are busy: lock exists at ${lockPath}`);
    }
    throw error;
  });
  let temporaryPath: string | undefined;
  try {
    const { invalidPresets, invalidBundledModels, ...latest } = await loadPreferences(path);
    if (change && invalidPresets !== undefined) throw new Error(`Repair invalid presets in ${path} before saving presets.`);
    if (change && invalidBundledModels !== undefined) throw new Error(`Unknown or invalid bundled assignments in ${path}. Check your pi-context version before saving presets.`);
    const presets = invalidPresets !== undefined ? invalidPresets : change?.next ?? latest.presets;
    if (change && (!isDeepStrictEqual(latest.presets ?? [], change.previous) ||
        !isDeepStrictEqual(latest.bundledModels ?? {}, change.previousBundles ?? {}))) {
      throw new Error("Presets changed in another session. Reopen /pi-context and retry.");
    }
    const bundledModels = invalidBundledModels !== undefined ? invalidBundledModels : change === undefined ? latest.bundledModels
      : change.nextBundles && Object.keys(change.nextBundles).length ? change.nextBundles : undefined;
    const seen = new Set<string>();
    const merged: Exclusion[] = [];
    for (const { source, text, occurrence, count } of [...latest.disabled, ...additions]) {
      const key = JSON.stringify([source, text, occurrence, count]);
      if (!seen.has(key)) {
        seen.add(key);
        merged.push({ source, text, occurrence, count });
      }
    }
    const candidate = `${path}.${randomUUID()}.tmp`;
    const temporary = await open(candidate, "wx", 0o600);
    temporaryPath = candidate;
    try {
      await temporary.writeFile(`${JSON.stringify({ ...latest, disabled: merged, editor: editor ?? latest.editor, presets, bundledModels }, null, 2)}\n`, "utf8");
      await temporary.sync();
    } finally {
      await temporary.close();
    }
    await rename(temporaryPath, path);
    temporaryPath = undefined;
  } finally {
    try {
      if (temporaryPath !== undefined) await unlink(temporaryPath);
    } finally {
      try {
        await lock.close();
      } finally {
        await unlink(lockPath);
      }
    }
  }
}
