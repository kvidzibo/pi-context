import { dirname, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DefaultPackageManager, SettingsManager, type PackageSource, type ResolvedResource } from "@earendil-works/pi-coding-agent";

// The SDK needs the CLI's built-in extension names to resolve their +/- settings.
export const builtinExtensions = ["llama.cpp", "codemode", "tool-search", "mcp"];

export interface Toggles {
  /** User-scope extensions from Pi settings, including disabled ones. */
  resources: ResolvedResource[];
  /** Saves the state to user settings; it applies after /reload. */
  set(resource: ResolvedResource, enabled: boolean): Promise<void>;
}

const TYPES = ["extensions", "skills", "prompts", "themes"] as const;

export async function resolveUserResources(cwd: string, agentDir: string, settingsManager: SettingsManager, builtins = false) {
  const [failure] = settingsManager.drainErrors();
  if (failure) throw failure.error;
  const resolved = await new DefaultPackageManager({ cwd, agentDir, settingsManager, builtinExtensions: builtins ? builtinExtensions : [] }).resolve(async () => "skip");
  const states = new Map(TYPES.flatMap(type => resolved[type].map(r => [`${type}:${r.path}`, r.enabled] as const)));
  return { resources: resolved.extensions.filter(r => r.metadata.scope === "user"), states };
}

export function extensionFilter(resource: ResolvedResource, agentDir: string) {
  const { metadata, path } = resource;
  const packaged = metadata.origin === "package";
  if (path.startsWith("builtin:")) return { source: undefined, pattern: path };
  return {
    source: packaged ? metadata.source : undefined,
    pattern: relative(metadata.baseDir ?? (packaged ? dirname(path) : agentDir), path),
  };
}

/** Same `+path` / `-path` entries that `pi config` writes, so both tools stay interchangeable. */
export async function loadToggles(cwd: string, agentDir: string, builtins = false): Promise<Toggles> {
  // Project settings are left to `pi config --local`: they need a trust decision.
  const open = () => SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  let { states, resources } = await resolveUserResources(cwd, agentDir, open(), builtins);
  return {
    resources,
    async set(resource, enabled) {
      const { source, pattern } = extensionFilter(resource, agentDir);
      const global = open().getGlobalSettings();
      const extensions = global.extensions ?? [];
      const packages: PackageSource[] = global.packages ?? [];
      let entries = extensions;
      type Change = { extensions: string[] } | { packages: PackageSource[] };
      let change = (updated: string[]): Change => ({ extensions: updated });
      if (source !== undefined) {
        const index = packages.findIndex((pkg) => (typeof pkg === "string" ? pkg : pkg.source) === source);
        if (index === -1) throw new Error(`package ${source} is not in user settings`);
        const pkg = packages[index];
        const filters = typeof pkg === "string" ? { source: pkg } : pkg;
        entries = filters.extensions ?? [];
        change = (updated) => {
          const { extensions: _, ...rest } = filters;
          const next = updated.length || filters.extensions?.length === 0 ? { ...rest, extensions: updated } : rest;
          return { packages: packages.with(index, Object.keys(next).length === 1 ? next.source : next) };
        };
      }
      // Plain entries discover resources; only a previous override for this path is replaced.
      const cleared = entries.filter((entry) => !/^[!+-]/.test(entry) || entry.slice(1) !== pattern);
      // Pi's filters interact (allowlists, empty arrays, manifests): keep a change only if it did
      // exactly what was asked and nothing else. Enabling first tries just dropping the override.
      const key = `extensions:${resource.path}` as const;
      for (const updated of enabled ? [cleared, [...cleared, `+${pattern}`]] : [[...cleared, `-${pattern}`]]) {
        const patch = change(updated);
        // Never persist a trial: even restoring an absent setting as [] changes the file.
        const trial = SettingsManager.inMemory({ ...global, ...patch }, { projectTrusted: false });
        const candidate = await resolveUserResources(cwd, agentDir, trial, builtins);
        if (candidate.states.get(key) !== enabled || candidate.states.size !== states.size ||
          [...states].some(([path, state]) => path !== key && candidate.states.get(path) !== state)) continue;

        // Resolution can take time. Don't overwrite settings edited during the trial.
        const settings = open();
        if (!isDeepStrictEqual(settings.getGlobalSettings(), global)) {
          throw new Error("Pi settings changed during validation; reopen the Extensions tab and retry");
        }
        if ("extensions" in patch) settings.setExtensionPaths(patch.extensions);
        else settings.setPackages(patch.packages);
        await settings.flush();
        const errors = settings.drainErrors();
        if (errors.length) throw errors[0].error;
        states = candidate.states;
        resource.enabled = enabled;
        return;
      }
      throw new Error("Pi cannot apply this without changing other resources; use pi config or edit settings.json");
    },
  };
}
