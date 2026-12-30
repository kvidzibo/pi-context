import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parsePrivate } from "./capture.ts";
import { bundleIds, globalProfile, validBundledRules } from "./instructions.ts";
import { storedOverrideKey } from "./links.ts";
import { updateLocked } from "./locked-file.ts";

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

export type Override =
  | { kind: "agents"; value: string }
  | { kind: "rules"; value: Preset["rules"] }
  | { kind: "codemode"; value: number | null }
  | { kind: "compactParameters"; value: boolean }
  | { kind: "compactAt"; value: number | null }
  | { kind: "rule"; id: string; value: string | null }
  | { kind: "launchTools"; value: string[] | null }
  | { kind: "allowedExtensions"; value: string[] | null }
  | { kind: "extension"; path: string; value: boolean }
  | { kind: "exclusion"; entry: Exclusion; value: boolean }
  | { kind: "description"; name: string; source: string; value: string | null };

export interface Link {
  bundle: string;
  approved: string[];
  overrides: Override[];
}

export interface Preset {
  /** Resolved for editing and use; only the link and local metadata go to disk. */
  link?: Link;
  name: string;
  models: string[];
  disabled: Exclusion[];
  rules: "auto" | string[];
  descriptions?: DescriptionOverride[];
  codemode?: { maxOutputTokens: number };
  compactParameters?: true;
  /** Context tokens above which Pi compacts. Absent keeps Pi's own setting. */
  compactAt?: number;
  bundledRules?: string[];
  /** IDs that no longer show as New, including rules toggled back off. Absent on legacy presets. */
  knownBundledRules?: string[];
  /** "auto", "original", "off", a bundled profile ID, or a Markdown filename. */
  agents: string;
  disabledExtensions: string[];
  /** When present (even empty), replaces the denylist, which must be empty. */
  allowedExtensions?: string[];
  /** Exact --tools selection for launchers; does not change an open session. */
  launchTools?: string[];
  /** Restrict worker launches, not interactive Pi sessions. */
  launchExtensions?: "providers";
  /** Opaque labels interpreted only by the launcher. */
  tags?: string[];
}

export function defaultPreset(): Preset {
  return { name: "Default", models: [], rules: [], knownBundledRules: [], agents: "original", disabledExtensions: [], disabled: [] };
}

export function validName(name: unknown): name is string {
  return isEditor(name) && name.trim() === name && name.toLowerCase() !== "default";
}

export type BundleModels = Record<string, string[]>;

function unique(set: Set<string>, key: string) {
  if (set.has(key)) return false;
  set.add(key);
  return true;
}

function validAssignments(keys: unknown, models: Set<string>) {
  return Array.isArray(keys) && keys.every(m => isEditor(m) && m.includes("/") && unique(models, m));
}

export function validModels(value: unknown): value is string[] {
  return validAssignments(value, new Set());
}

function validBundles(value: unknown, models: Set<string>): value is BundleModels {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.entries(value).every(([id, keys]) =>
    bundleIds.includes(id) && validAssignments(keys, models));
}

const file = (v: unknown) => isEditor(v) && !/[\\/]/.test(v) && !v.startsWith(".") && v.endsWith(".md");
const validFiles = (v: unknown) => v === "auto" || (Array.isArray(v) && v.every(file));
const validAgents = (v: string) => ["auto", "original", "off"].includes(v) || globalProfile(v) !== undefined || file(v);

export const launchToolNames: readonly string[] = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];

export function validLaunchTools(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && new Set(value).size === value.length &&
    value.every(name => launchToolNames.includes(name));
}

export const minCompactAt = 10_000;
export const compactAtValue = (limit?: number | null) => limit ? limit.toLocaleString("en-US") + " tokens" : "Pi default";
export function validCompactAt(value: unknown): value is number {
  return Number.isSafeInteger(value) && value as number >= minCompactAt;
}

export const builtin = /^builtin:[\w.-]+$/;
function validAllowlist(value: unknown) {
  return Array.isArray(value) && new Set(value).size === value.length &&
    value.every(v => isEditor(v) && (isAbsolute(v) || builtin.test(v)));
}

export function validPresets(value: unknown): value is Preset[] {
  const names = new Set<string>(), models = new Set<string>();
  return Array.isArray(value) && value.every(p =>
    p && validName(p.name) && unique(names, p.name.toLowerCase()) &&
    validAssignments(p.models, models) &&
    Array.isArray(p.disabled) && p.disabled.every(isExclusion) &&
    validFiles(p.rules) &&
    (p.descriptions === undefined || validOverrides(p.descriptions)) &&
    (p.codemode === undefined || (Number.isSafeInteger(p.codemode?.maxOutputTokens) && p.codemode.maxOutputTokens > 0)) &&
    (p.compactParameters === undefined || p.compactParameters === true) &&
    (p.compactAt === undefined || validCompactAt(p.compactAt)) &&
    (p.bundledRules === undefined || validBundledRules(p.bundledRules)) &&
    (p.knownBundledRules === undefined || (Array.isArray(p.knownBundledRules) && p.knownBundledRules.every(isEditor))) &&
    (p.launchTools === undefined || validLaunchTools(p.launchTools)) &&
    (p.launchExtensions === undefined || p.launchExtensions === "providers") &&
    (p.tags === undefined || (Array.isArray(p.tags) && p.tags.every(isEditor))) &&
    validAgents(p.agents) &&
    Array.isArray(p.disabledExtensions) && p.disabledExtensions.every((v: unknown) => isEditor(v) && isAbsolute(v)) &&
    (p.allowedExtensions === undefined || (!p.disabledExtensions.length && validAllowlist(p.allowedExtensions))));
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

export type LinkedPreset = Pick<Preset, "name" | "models" | "knownBundledRules"> & { link: Link };
export type StoredPreset = Preset | LinkedPreset;
export type UnsupportedPreset = Pick<Preset, "name" | "models">;

function validOverride(o: Override): boolean {
  if (!o) return false;
  switch (o.kind) {
    case "agents": return validAgents(o.value);
    case "rules": return validFiles(o.value);
    case "codemode": return o.value === null || (Number.isSafeInteger(o.value) && o.value > 0);
    case "compactParameters": return typeof o.value === "boolean";
    case "compactAt": return o.value === null || validCompactAt(o.value);
    // Retired rules stay dormant and resettable, without invalidating unrelated presets.
    case "rule": return isEditor(o.id) && /^[a-z0-9-]+\/[a-z0-9-]+$/.test(o.id) &&
      (o.value === null || o.value === o.id || (isEditor(o.value) && o.value.startsWith(o.id + "/") &&
        /^[a-z0-9-]+$/.test(o.value.slice(o.id.length + 1))));
    case "launchTools": return o.value === null || validLaunchTools(o.value);
    case "allowedExtensions": return o.value === null || validAllowlist(o.value);
    case "extension": return isEditor(o.path) && isAbsolute(o.path) && typeof o.value === "boolean";
    case "exclusion": return isExclusion(o.entry) && typeof o.value === "boolean";
    case "description": return isEditor(o.name) && isEditor(o.source) && (o.value === null || validDescription(o.value));
    default: return false;
  }
}

// Fields this version doesn't know come from a newer one. Ignoring them would misapply the preset, and editing it could drop them.
const hasOnly = (value: object, keys: string[]) => Object.keys(value).every(key => keys.includes(key));
const linkedKeys = ["name", "models", "knownBundledRules", "link"];
// Older versions also saved reviewMethodology, which no longer has an effect.
const presetKeys = [...linkedKeys, "disabled", "rules", "descriptions", "codemode", "compactParameters", "compactAt", "bundledRules", "agents",
  "disabledExtensions", "allowedExtensions", "launchTools", "launchExtensions", "tags", "reviewMethodology"];
const overrideKeys = ["kind", "value", "id", "path", "entry", "name", "source"];

function validStored(value: unknown): value is StoredPreset[] {
  if (!Array.isArray(value)) return false;
  const locals = [];
  for (const p of value) {
    if (p?.link === undefined) {
      if (p && (!hasOnly(p, presetKeys) || !hasOnly(p.codemode ?? {}, ["maxOutputTokens"]))) return false;
      locals.push(p);
      continue;
    }
    const { name, models, knownBundledRules, link } = p;
    const seen = new Set<string>();
    if (!hasOnly(p, linkedKeys) || !isEditor(link?.bundle) || !hasOnly(link, ["bundle", "approved", "overrides"]) || !Array.isArray(link.approved) || !link.approved.every(isEditor) ||
        !Array.isArray(link.overrides) || !link.overrides.every((o: Override) => validOverride(o) && hasOnly(o, overrideKeys) && unique(seen, storedOverrideKey(o)))) return false;
    locals.push({ ...defaultPreset(), name, models, knownBundledRules });
  }
  return validPresets(locals);
}

/** Entries this version can't read, usually saved by a newer one. Only named ones with clear assignments can be set aside. */
function setAside(presets: unknown) {
  if (!Array.isArray(presets)) return;
  const usable: StoredPreset[] = [], unsupported: UnsupportedPreset[] = [];
  for (const p of presets) {
    if (validStored([p])) usable.push(p);
    else if (validName(p?.name) && validModels(p.models)) unsupported.push({ name: p.name, models: p.models });
    else return;
  }
  // Names and assignments must be unique across both, or it isn't clear which entry a request means.
  if (unsupported.length && validStored([...usable, ...unsupported.map(p => ({ ...defaultPreset(), ...p }))])) return { usable, unsupported };
}

export function describeUnsupported(presets: UnsupportedPreset[], path: string) {
  return `Unsupported or invalid ${presets.length === 1 ? "preset" : "presets"} ${presets.map(p => `"${p.name}"`).join(", ")} in ${path}. ` +
    "Run /reload or update pi-context. Until then, their models use Default and presets can't be saved.";
}

/** Describes the first entry that makes the whole list invalid, including a duplicate name or assignment. */
export function describeInvalid(presets: unknown) {
  if (!Array.isArray(presets)) return "Invalid presets";
  const index = presets.findIndex((_, i) => !validStored(presets.slice(0, i + 1)));
  const name = presets[index]?.name;
  return `Invalid preset ${isEditor(name) ? `"${name}" ` : ""}(#${index + 1})`;
}

export const footerDefaults = {
  icon: true, preset: true, tokenDelta: true, percentDelta: true,
  tokensUsed: false, windowSize: false, percentUsed: false, usageBar: false, compactions: true,
};
export type FooterSettings = typeof footerDefaults;
export const footerKeys = Object.keys(footerDefaults) as (keyof FooterSettings)[];

export interface Preferences {
  footer?: Partial<FooterSettings>;
  presets?: StoredPreset[];
  bundledModels?: BundleModels;
  /** Models that reach tools only through codemode scripts, whatever the preset. */
  codemodeOnly?: string[];
  /** Opaque on purpose: unrelated writes must preserve malformed preset data. */
  invalidPresets?: unknown;
  /** Set when only these named entries of `invalidPresets` can't be used. `presets` then holds the others. */
  unsupportedPresets?: UnsupportedPreset[];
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

type Stored = Record<string, unknown> & { version: 1; disabled: Exclusion[] };

async function readStored(path: string): Promise<Stored> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return { version: 1, disabled: [] };
    throw error;
  }
  const value: unknown = parsePrivate(text, path);
  if (
    typeof value !== "object" || value === null ||
    !("version" in value) || value.version !== 1 ||
    !("disabled" in value) || !Array.isArray(value.disabled) ||
    !value.disabled.every(isExclusion)
  ) {
    throw new Error(`Invalid preferences at ${path}`);
  }
  return value as Stored;
}

export async function loadPreferences(path: string): Promise<Preferences> {
  return parsePreferences(await readStored(path));
}

function parsePreferences(value: Stored): Preferences {
  const { presets, bundledModels } = value;
  const result: Preferences = { version: 1, disabled: value.disabled };
  if (isEditor(value.editor)) result.editor = value.editor;
  if (validModels(value.codemodeOnly)) result.codemodeOnly = value.codemodeOnly;
  const footer = footerFields(value.footer);
  if (footer) {
    result.footer = {};
    for (const key of footerKeys) {
      if (typeof footer[key] === "boolean") result.footer[key] = footer[key];
    }
  }
  if (presets !== undefined) {
    if (validStored(presets)) result.presets = presets;
    else {
      result.invalidPresets = presets;
      const split = setAside(presets);
      if (split) {
        result.unsupportedPresets = split.unsupported;
        if (split.usable.length) result.presets = split.usable;
      }
    }
  }
  // A newer install may know additional bundle IDs. Keep the whole assignment
  // block intact without allowing unknown or conflicting keys to shadow locals.
  if (bundledModels !== undefined) {
    const assigned = new Set([...result.presets ?? [], ...result.unsupportedPresets ?? []].flatMap(p => p.models));
    if (validBundles(bundledModels, assigned)) {
      result.bundledModels = Object.fromEntries(Object.entries(bundledModels).filter(([, keys]) => keys.length));
    } else result.invalidBundledModels = bundledModels;
  }
  return result;
}

function footerFields(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Merges exclusions into the file; `editor`, when given, replaces the saved editor command. */
export async function savePreferences(path: string, disabled: Exclusion[], editor?: string,
  change?: { previous: StoredPreset[]; next: StoredPreset[]; previousBundles?: BundleModels }): Promise<void> {
  if (change) {
    change = structuredClone(change);
    if (!validStored(change.next)) throw new Error("Invalid preset or duplicate name or assignment");
  }
  if (!Array.isArray(disabled) || !disabled.every(isExclusion)) {
    throw new Error("Invalid exclusions: refusing to save preferences");
  }
  if (editor !== undefined && !isEditor(editor)) throw new Error("Invalid editor command: refusing to save preferences");
  // Snapshot caller-owned values before yielding, preserving exact text.
  const additions = disabled.map(({ source, text, occurrence, count }) => ({ source, text, occurrence, count }));
  await updatePreferences(path, (stored, latest) => {
    const { invalidPresets, unsupportedPresets, invalidBundledModels } = latest;
    // This version can't write them back reliably, for example after a rename or a new assignment.
    if (change && unsupportedPresets) throw new Error(describeUnsupported(unsupportedPresets, path));
    if (change && invalidPresets !== undefined) throw new Error(`Repair invalid presets in ${path} before saving presets.`);
    if (change && invalidBundledModels !== undefined) throw new Error(`Unknown or invalid bundled assignments in ${path}. Check your pi-context version before saving presets.`);
    if (change && (!isDeepStrictEqual(latest.presets ?? [], change.previous) ||
        !isDeepStrictEqual(latest.bundledModels ?? {}, change.previousBundles ?? {}))) {
      throw new Error("Presets changed in another session. Reopen /pi-context and retry.");
    }
    if (change) {
      stored.presets = change.next;
      delete stored.bundledModels;
    }
    const seen = new Set<string>();
    const merged: Exclusion[] = [];
    for (const entry of [...latest.disabled, ...additions]) {
      const { source, text, occurrence, count } = entry;
      const key = JSON.stringify([source, text, occurrence, count]);
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(entry);
      }
    }
    stored.disabled = merged;
    if (editor !== undefined) stored.editor = editor;
  });
}

// Merge only the toggled setting under the same lock as preset and editor writes.
export async function saveFooter(path: string, patch: Partial<FooterSettings> | null) {
  let saved: Partial<FooterSettings> | undefined;
  await updatePreferences(path, (stored, latest) => {
    saved = patch ? { ...latest.footer, ...patch } : undefined;
    const footer = { ...footerFields(stored.footer), ...patch };
    if (!patch) for (const key of footerKeys) delete footer[key];
    stored.footer = Object.keys(footer).length ? footer : undefined;
  });
  return { ...footerDefaults, ...saved };
}

export async function saveCodemodeOnly(path: string, model: string, on: boolean) {
  let saved: string[] = [];
  await updatePreferences(path, (stored, latest) => {
    if (stored.codemodeOnly !== undefined && !latest.codemodeOnly) {
      throw new Error(`Repair invalid codemodeOnly in ${path} before changing Codemode only.`);
    }
    const others = latest.codemodeOnly?.filter(key => key !== model) ?? [];
    saved = on ? [...others, model] : others;
    stored.codemodeOnly = saved.length ? saved : undefined;
  });
  return saved;
}

// Update only the changed keys of the stored object, so settings that are invalid or
// from a newer version survive. `latest` holds the validated values.
async function updatePreferences(path: string, update: (stored: Stored, latest: Preferences) => void) {
  await updateLocked(path, async () => {
    const stored = await readStored(path);
    update(stored, parsePreferences(stored));
    return `${JSON.stringify(stored, null, 2)}\n`;
  });
}
