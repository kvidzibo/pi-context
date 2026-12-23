import { createHash } from "node:crypto";
import { DefaultPackageManager, SettingsManager, type ExtensionAPI, type ResolvedResource } from "@earendil-works/pi-coding-agent";
import type { Preset } from "./preferences.ts";
import { real, selfPaths } from "./reload.ts";
import { selectPreset } from "./roles.ts";

interface LaunchRequest {
  role: string;
  model: string;
  cwd: string;
  reply: (plan: Promise<{ fingerprint: string; extensions?: string[] } | undefined>) => void;
}

// The child reads its own settings. Match the exact resolved preset, including
// linked overrides, rather than silently mixing two concurrent revisions.
export function fingerprint(preset: Preset) {
  return createHash("sha256").update(JSON.stringify(preset)).digest("hex");
}

export interface CatalogTarget {
  role?: string;
  model: string;
  resources: () => Promise<ResolvedResource[]>;
}

export function registerLauncher(pi: ExtensionAPI, agentDir: string, catalog: (target: CatalogTarget) => Promise<Preset[]>, active: () => Preset | undefined) {
  async function resolve(cwd: string) {
    // Explicit -e bypasses project trust. Resolve only user resources, without
    // running factories or installing missing packages. Pi's package manager
    // needs the CLI's built-in names to apply the user's +/-builtin: settings.
    const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
    const [failure] = settingsManager.drainErrors();
    if (failure) throw failure.error;
    const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager,
      builtinExtensions: ["llama.cpp", "codemode", "tool-search", "mcp"] });
    let missing: string | undefined;
    const { extensions } = await manager.resolve(async source => {
      missing ??= source;
      return "skip";
    });
    return { extensions, missing };
  }

  async function plan({ role, model, cwd }: LaunchRequest) {
    // Resolve at most once: Worker defaults and the explicit list must see the same resources.
    let resolved: ReturnType<typeof resolve> | undefined;
    const snapshot = () => resolved ??= resolve(cwd);
    const resources = async () => (await snapshot()).extensions;
    const preset = selectPreset(await catalog({ role, model, resources }), model, role);
    if (!preset) return;
    const result = { fingerprint: fingerprint(preset) };
    if (!preset.disabledExtensions.length) return result;

    // Only explicit lists would silently omit extensions installed by the child.
    const { extensions: available, missing } = await snapshot();
    if (missing) throw new Error("Missing source: " + missing);
    const self = selfPaths(pi);
    const disabled = new Set(preset.disabledExtensions.map(real));
    const extensions = available
      .filter(r => r.enabled && r.metadata.scope === "user")
      .map(r => r.path)
      .filter(path => path.startsWith("builtin:") || self.has(real(path)) || !disabled.has(real(path)));
    if (!extensions.some(path => self.has(real(path)))) {
      throw new Error("Filtered launches require pi-context enabled in user settings.");
    }
    return { ...result, extensions };
  }

  // Pi's event bus is synchronous; return the promise before yielding so
  // callers can distinguish an absent extension from a failed resolution.
  pi.events.on("pi-context:launch-v1", data => {
    const request = data as LaunchRequest;
    request.reply(plan(request));
  });
  pi.events.on("pi-context:active-v1", data => {
    const preset = active();
    if (preset) (data as { reply: (id: string) => void }).reply(fingerprint(preset));
  });
}
