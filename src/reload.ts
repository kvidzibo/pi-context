import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DefaultPackageManager, DefaultResourceLoader, type ExtensionAPI, type ExtensionCommandContext, type ToolInfo } from "@earendil-works/pi-coding-agent";
import type { Preset } from "./preferences.ts";
import { loadToggles } from "./toggle.ts";
import { coreTool } from "./sources.ts";

export function real(path: string) {
  if (path.startsWith("builtin:")) return path;
  try { return realpathSync(path); } catch { return path; }
}

// Check the resolved identity of a discovered resource, never use saved
// entries as launch paths. A retargeted symlink must not gain admission.
export function extensionAllowed(preset?: Preset) {
  if (preset?.allowedExtensions) {
    const allowed = new Set(preset.allowedExtensions);
    return (key: string) => allowed.has(key);
  }
  const disabled = new Set(preset?.disabledExtensions.map(real));
  return (key: string) => !disabled.has(key);
}

export function selfPaths(pi: Pick<ExtensionAPI, "getCommands">) {
  const paths = new Set(["../index.ts", "./index.ts"].map(path => real(fileURLToPath(new URL(path, import.meta.url)))));
  for (const c of pi.getCommands()) if (c.source === "extension" && c.name === "pi-context") paths.add(real(c.sourceInfo.path));
  return paths;
}

export interface Loadout {
  allowed?: string[];
  disabled: string[];
  unavailable: string[];
  // Keep only declaration metadata for comparisons, never extension callbacks.
  omitted: ToolInfo[];
}

// Pi doesn't expose a per-reload filter. Interpose only at discovery, before
// factories register hooks, commands or tools. Never write settings or elevate
// resources. The freshly loaded copy reads the handoff during session_start.
const handoff = Symbol.for("pi-context:reload");
type ScopedReload = DefaultResourceLoader["reload"] & { [handoff]?: AsyncLocalStorage<Loadout> };
export function currentLoadout(): Loadout {
  return (DefaultResourceLoader.prototype.reload as ScopedReload)[handoff]?.getStore() ?? { disabled: [], unavailable: [], omitted: [] };
}

export async function reloadExtensions(ctx: ExtensionCommandContext, pi: Pick<ExtensionAPI, "getActiveTools" | "getAllTools" | "getCommands">,
  preset: Preset | undefined, previous: Loadout, agentDir: string) {
  // Pi marks even a redundant +builtin:foo as project-scoped. Require the
  // user's own settings to enable it too. Resolve before ctx.reload() shuts
  // down the extension runtime so invalid settings can't leave it unusable.
  const allowlist = preset?.allowedExtensions;
  const userBuiltins = new Set<string>();
  if (allowlist?.some(path => path.startsWith("builtin:"))) {
    const { resources } = await loadToggles(ctx.cwd, agentDir, true);
    for (const r of resources) if (r.enabled && r.path.startsWith("builtin:")) userBuiltins.add(r.path);
  }
  const prototype = DefaultResourceLoader.prototype;
  const original: ScopedReload = prototype.reload;
  if (original[handoff]) throw new Error("Another preset reload is in progress.");
  const scope = new AsyncLocalStorage<Loadout>();
  const self = selfPaths(pi);
  const disabled = preset?.disabledExtensions.filter(path => !self.has(real(path))) ?? [];
  const allowed = extensionAllowed(preset);
  const active = new Set(pi.getActiveTools());
  const tools = [...previous.omitted, ...pi.getAllTools().filter(t => active.has(t.name))];
  const loadout: Loadout = { disabled: [], unavailable: [], omitted: [] };
  // Target only the resource loader reloading this command. A separate SDK
  // session or a resolver used by a shutdown hook must see normal discovery.
  const scoped: ScopedReload = async function(this: DefaultResourceLoader, ...args) {
    if (scope.getStore() !== loadout || !this.getExtensions().extensions.some(e =>
      e.commands.has("pi-context") && self.has(real(e.resolvedPath)))) return original.apply(this, args);

    // This instance field is Pi-specific. If it moves, do a normal reload
    // and keep showing "Reload required" instead of claiming success.
    const manager: unknown = Reflect.get(this, "packageManager");
    if (!(manager instanceof DefaultPackageManager) || Object.hasOwn(manager, "resolve")) return original.apply(this, args);
    const resolve = manager.resolve.bind(manager);
    const suppressed = new Set<string>();
    manager.resolve = async (...params) => {
      const result = await resolve(...params);
      return { ...result, extensions: result.extensions.filter(resource => {
        const path = real(resource.path);
        if (self.has(path)) return true;
        const eligible = resource.metadata.scope === "user" || userBuiltins.has(path);
        if (eligible ? allowed(path) : !allowlist) return true;
        if (resource.enabled) suppressed.add(path);
        return false;
      }) };
    };
    try {
      await original.apply(this, args);
      // Explicit -e paths can still win. Check the actual loaded set.
      const { extensions } = this.getExtensions();
      const loaded = new Set(extensions.map(e => real(e.resolvedPath)));
      for (const path of loaded) suppressed.delete(path);
      loadout.unavailable = disabled.filter(path => !loaded.has(path) && !suppressed.has(path));
      if (allowlist && [...loaded].every(path => self.has(path) || allowed(path))) {
        loadout.allowed = allowlist;
      }
      loadout.disabled = [...suppressed];
      // Re-enabling a replacement hides the restored core definition from getAllTools().
      // Keep that observed fallback for projections that exclude the replacement again.
      loadout.omitted = tools.filter(t => coreTool(t.name, t.sourceInfo)
        ? extensions.some(e => e.tools.has(t.name))
        : suppressed.has(real(t.sourceInfo.path)));
    } finally {
      Reflect.deleteProperty(manager, "resolve");
    }
  };
  scoped[handoff] = scope;
  prototype.reload = scoped;
  try {
    await scope.run(loadout, () => ctx.reload());
  } finally {
    if (prototype.reload === scoped) prototype.reload = original;
    scope.disable();
  }
}
