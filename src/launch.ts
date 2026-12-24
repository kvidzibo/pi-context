import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { DefaultPackageManager, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { launchPreset, presetNames } from "./catalog.ts";
import { bundledChoices } from "./instructions.ts";
import type { Preset } from "./preferences.ts";
import { real, selfPaths } from "./reload.ts";
import { legacyPreset } from "./roles.ts";

interface LaunchPlan {
  fingerprint: string;
  extensions?: string[];
  launchExtensions?: "providers";
  tags?: string[];
  ruleIds: string[];
}

interface LaunchRequest {
  preset: string;
  model: string;
  cwd: string;
  providerExtensions?: string[];
  reply: (plan: Promise<LaunchPlan | undefined>) => void;
}

// The child reads its own settings. Match the exact resolved preset, including
// linked overrides, rather than silently mixing two concurrent revisions.
export function fingerprint(preset: Preset) {
  return createHash("sha256").update(JSON.stringify(preset)).digest("hex");
}

// Extension factories can register providers dynamically. Don't run them to
// guess which one owns the model, or load a fallback's provider on every attempt.
function providerPaths(provider: string, mappings: string[]) {
  const paths = new Set<string>();
  for (const mapping of mappings) {
    const match = /^([^=/\s]+)=(.+)$/.exec(mapping);
    if (!match || !isAbsolute(match[2])) throw new Error("Expected --provider-extension PROVIDER=/absolute/path");
    if (match[1] === provider) paths.add(real(match[2]));
  }
  return paths;
}

// A startup exclusion can hide a bullet or a whole section. The final prompt
// isn't available before spawn, so don't advertise rules that may be hidden.
function ruleIds(preset: Preset) {
  return bundledChoices(preset.bundledRules ?? []).filter(choice => !preset.disabled.some(({ source, text }) =>
    ["prompt", "section:rules", "section:model_rules"].includes(source) && text.includes("- " + choice.text)))
    .map(choice => choice.id);
}

export async function launchPlan({ preset: name, model, cwd, providerExtensions = [] }: Omit<LaunchRequest, "reply">, agentDir: string,
  presets: Preset[], isSelf: (path: string) => boolean): Promise<LaunchPlan | undefined> {
  const preset = launchPreset(presets, name, model);
  const isolated = preset?.launchExtensions === "providers";
  if (providerExtensions.length && (!isolated || !model)) {
    throw new Error("--provider-extension requires a provider-only preset and a provider/id model.");
  }
  if (!preset) return;
  const result: LaunchPlan = {
    fingerprint: fingerprint(preset), launchExtensions: preset.launchExtensions, tags: preset.tags, ruleIds: ruleIds(preset),
  };
  if (!isolated && !preset.disabledExtensions.length) return result;
  const provider = model.split("/")[0];
  const required = providerPaths(provider, providerExtensions);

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
    .filter(path => {
      if (path.startsWith("builtin:")) return !isolated || (provider === "llama.cpp" && path === "builtin:llama.cpp");
      const key = real(path);
      if (isSelf(key)) return true;
      if (disabled.has(key)) return false;
      return !isolated || required.delete(key);
    });
  if (required.size) throw new Error("Provider extension not enabled at user scope or excluded by preset: " + [...required].join(", "));
  if (!extensions.some(path => isSelf(real(path)))) {
    throw new Error("Filtered launches require pi-context enabled in user settings.");
  }
  return { ...result, extensions };
}

export function registerLauncher(pi: ExtensionAPI, agentDir: string, catalog: () => Promise<Preset[]>, active: () => Preset | undefined) {
  async function plan(request: Omit<LaunchRequest, "preset">, select: (locals: Preset[]) => string) {
    const self = selfPaths(pi);
    const locals = await catalog();
    return launchPlan({ ...request, preset: select(locals) }, agentDir, locals, path => self.has(path));
  }

  // Reply synchronously with a promise so callers can distinguish an absent
  // extension from a failed lookup.
  pi.events.on("pi-context:presets-v1", data => {
    const { reply } = data as { reply: (names: Promise<string[]>) => void };
    reply(catalog().then(presetNames));
  });
  pi.events.on("pi-context:launch-v2", data => {
    const request = data as LaunchRequest;
    request.reply(plan(request, () => request.preset));
  });
  pi.events.on("pi-context:launch-v1", data => {
    const request = data as Omit<LaunchRequest, "preset"> & { role: string };
    request.reply(plan(request, locals => legacyPreset(locals, request.role)));
  });
  pi.events.on("pi-context:active-v1", data => {
    const preset = active();
    if (preset) (data as { reply: (id: string) => void }).reply(fingerprint(preset));
  });
}
