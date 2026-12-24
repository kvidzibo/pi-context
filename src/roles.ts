import type { Preset } from "./preferences.ts";

// An empty provider can never be a model key. Keeping these in the existing
// assignment lists preserves validation, locking and linked/bundled storage.
const prefix = "/agent/";
export function roleKey(role: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(role)) throw new Error("Use a valid agent name.");
  return prefix + role;
}

export const isRole = (key: string) => key.startsWith(prefix);
export const assignmentLabel = (key: string) => isRole(key) ? key.slice(prefix.length) : key;

// Compatibility for launchers that still keep their assignment in pi-context.
export function legacyPreset(presets: Preset[], role: string) {
  const key = roleKey(role);
  return presets.find(p => p.models.includes(key))?.name ?? "Default";
}
