import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { real } from "./reload.ts";
import { extensionFilter, resolveUserResources } from "./toggle.ts";

// Keep the inverse with the filters in the same locked write. Never snapshot
// other settings, or replace a whole package when undoing a single exclusion.
interface Exclusion {
  source?: string;
  pattern: string;
  path: string;
  empty?: "string" | "absent";
}
type GlobalSettings = ReturnType<SettingsManager["getGlobalSettings"]> & { piContextExtensionUndo?: Exclusion[] };

function filters(settings: GlobalSettings, source?: string) {
  if (source === undefined) return { target: settings };
  const packages = settings.packages ?? [];
  const index = packages.findIndex(p => (typeof p === "string" ? p : p.source) === source);
  if (index === -1) return;
  const pkg = packages[index];
  const target = typeof pkg === "string" ? { source: pkg } : pkg;
  return {
    target, wasString: typeof pkg === "string",
    expand() { packages[index] = target; },
    compact() { if (Object.keys(target).length === 1) packages[index] = source; },
  };
}

// The public setters enqueue separate writes for packages and extensions.
// Use Pi's own global settings lock, or fail closed on an incompatible host.
interface Storage {
  withLock(scope: "global", update: (current?: string) => string | undefined): void;
}

export function hasExtensionUndo(cwd: string, agentDir: string) {
  const settings: GlobalSettings = SettingsManager.create(cwd, agentDir, { projectTrusted: false }).getGlobalSettings();
  return settings.piContextExtensionUndo !== undefined;
}

export async function globalExtensionPlan(cwd: string, agentDir: string, self: Set<string>, disable?: string[]) {
  const manager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  const storage: Storage = Reflect.get(manager, "storage");
  if (typeof storage?.withLock !== "function") throw new Error("This Pi version cannot update extension filters together.");
  let original: string | undefined;
  storage.withLock("global", current => { original = current; return undefined; });
  const settings: GlobalSettings = JSON.parse((original ?? "{}").replace(/^\uFEFF/, ""));
  const resolve = () => resolveUserResources(cwd, agentDir, SettingsManager.inMemory(settings, { projectTrusted: false }));
  const { resources, states } = await resolve();
  const expected = new Map(states);
  const paths: string[] = [];
  if (disable) {
    if (settings.piContextExtensionUndo !== undefined) {
      throw new Error("Restore previous extension settings before applying another preset globally.");
    }
    const undo: Exclusion[] = [];
    for (const resource of resources) {
      const path = real(resource.path);
      if (!resource.enabled || self.has(path) || !disable.includes(path)) continue;
      const { source, pattern } = extensionFilter(resource, agentDir);
      const group = filters(settings, source);
      if (!group) throw new Error("Package no longer in Pi settings: " + source);
      const { target, wasString } = group;
      group.expand?.();
      undo.push({ path, source, pattern, empty: wasString ? "string" : target.extensions ? undefined : "absent" });
      // Exact minus wins even over an existing plus. Leave the plus intact.
      (target.extensions ??= []).push("-" + pattern);
      expected.set(`extensions:${resource.path}`, false);
      paths.push(resource.path);
    }
    if (!undo.length) return;
    settings.piContextExtensionUndo = undo;
  } else {
    const undo = settings.piContextExtensionUndo;
    if (undo === undefined) return;
    if (!Array.isArray(undo) || !undo.length) throw new Error("Invalid piContextExtensionUndo in Pi settings.");
    for (const entry of undo.toReversed()) {
      if (typeof entry?.pattern !== "string" || typeof entry.path !== "string") throw new Error("Invalid global extension undo entry.");
      const group = filters(settings, entry.source);
      if (!group?.target.extensions) continue; // Package or overrides removed manually.
      const { target, compact } = group;
      const entries = group.target.extensions;
      const index = entries.lastIndexOf("-" + entry.pattern);
      if (index < 0) continue;
      const resource = resources.find(r => {
        const filter = extensionFilter(r, agentDir);
        return filter.source === entry.source && filter.pattern === entry.pattern;
      });
      if (resource && (real(resource.path) !== entry.path || self.has(entry.path))) {
        throw new Error("Extension target changed: " + resource.path);
      }
      entries.splice(index, 1);
      if (!entries.length) {
        // The first entry records the group's original shape, even when
        // its own filter was removed manually. An empty package list disables all.
        const empty = undo.find(e => e.source === entry.source)?.empty;
        if (entry.source !== undefined || empty) delete target.extensions;
        if (empty === "string") compact?.();
      }
      if (resource) expected.set(`extensions:${resource.path}`, true);
      paths.push(resource?.path ?? entry.path);
    }
    delete settings.piContextExtensionUndo;
  }
  const targets = paths.map(real);
  async function validate() {
    const candidate = await resolve();
    if (paths.some((path, i) => real(path) !== targets[i] || self.has(targets[i]))) {
      throw new Error("Extension target changed. Reopen /pi-context and retry.");
    }
    if (candidate.states.size !== expected.size || [...expected].some(([key, enabled]) => {
      const next = candidate.states.get(key);
      // Another manual exclusion can keep a restored extension off.
      return next !== enabled && (disable !== undefined || next !== states.get(key));
    })) {
      throw new Error("Pi cannot apply these filters without changing other resources. Check pi config.");
    }
  }
  await validate();
  return {
    paths,
    async save() {
      await validate();
      storage.withLock("global", current => {
        if (current !== original) throw new Error("Pi settings changed since preview. Reopen /pi-context and retry.");
        return JSON.stringify(settings, null, 2) + "\n";
      });
    },
  };
}
