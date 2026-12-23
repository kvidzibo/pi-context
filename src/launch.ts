import { createHash } from "node:crypto";
import { DefaultPackageManager, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Preset } from "./preferences.ts";
import { real, selfPaths } from "./reload.ts";
import { selectPreset } from "./roles.ts";

interface LaunchPlan {
  fingerprint: string;
  extensions?: string[];
}

interface LaunchRequest {
  role: string;
  model: string;
  cwd: string;
  reply: (plan: Promise<LaunchPlan | undefined>) => void;
}

// The child reads its own settings. Match the exact resolved preset, including
// linked overrides, rather than silently mixing two concurrent revisions.
export function fingerprint(preset: Preset) {
  return createHash("sha256").update(JSON.stringify(preset)).digest("hex");
}

export async function launchPlan({ role, model, cwd }: Omit<LaunchRequest, "reply">, agentDir: string,
  presets: Preset[], isSelf: (path: string) => boolean): Promise<LaunchPlan | undefined> {
  const preset = selectPreset(presets, model, role);
  if (!preset) return;
  const result = { fingerprint: fingerprint(preset) };
  if (!preset.disabledExtensions.length) return result;

  // Explicit -e bypasses project trust. Resolve only user resources, without
  // running factories or installing missing packages. Pi's package manager
  // needs the CLI's built-in names to apply the user's +/-builtin: settings.
  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  const [failure] = settingsManager.drainErrors();
  if (failure) throw failure.error;
  const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager,
    builtinExtensions: ["llama.cpp", "codemode", "tool-search", "mcp"] });
  // The child might install a missing package during discovery, but its
  // extensions would still be absent from an already-built explicit list.
  const resources = await manager.resolve(async () => "error");
  const disabled = new Set(preset.disabledExtensions.map(real));
  const extensions = resources.extensions
    .filter(r => r.enabled && r.metadata.scope === "user")
    .map(r => r.path)
    .filter(path => path.startsWith("builtin:") || isSelf(real(path)) || !disabled.has(real(path)));
  if (!extensions.some(path => isSelf(real(path)))) {
    throw new Error("Filtered launches require pi-context enabled in user settings.");
  }
  return { ...result, extensions };
}

export function registerLauncher(pi: ExtensionAPI, agentDir: string, catalog: () => Promise<Preset[]>, active: () => Preset | undefined) {
  async function plan(request: LaunchRequest) {
    const self = selfPaths(pi);
    return launchPlan(request, agentDir, await catalog(), path => self.has(path));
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
