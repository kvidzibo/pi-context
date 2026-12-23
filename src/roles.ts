import type { Preset } from "./preferences.ts";

// An empty provider can never be a model key. Keeping these in the existing
// assignment lists preserves validation, locking and linked/bundled storage.
const prefix = "/agent/";
export function roleKey(role: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(role)) throw new Error("Use an agent name like pi-child.");
  return prefix + role;
}

export const isRole = (key: string) => key.startsWith(prefix);
export const assignmentLabel = (key: string) => isRole(key) ? key.slice(prefix.length) : key;

export function selectPreset<T extends Pick<Preset, "models">>(presets: T[], model: string, role?: string) {
  const key = role && roleKey(role);
  return (key ? presets.find(p => p.models.includes(key)) : undefined)
    ?? presets.find(p => p.models.includes(model));
}
