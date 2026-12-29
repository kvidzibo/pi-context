import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { DefaultPackageManager, SettingsManager, type ExtensionAPI, type ResolvedResource } from "@earendil-works/pi-coding-agent";
import { launchPreset, presetNames } from "./catalog.ts";
import { bundledChoices, withCurrentLibrary } from "./instructions.ts";
import { requirePackaged } from "./pinned.ts";
import type { Preset } from "./preferences.ts";
import { extensionAllowed, real, selfPaths } from "./reload.ts";
import { builtinExtensions } from "./toggle.ts";

interface LaunchPlan {
  fingerprint: string;
  extensions?: string[];
  launchTools?: string[];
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

// Explicit paths bypass discovery at consumption. Pass the identity we check,
// never the mutable discovery alias or an unresolved filesystem path.
export function userExtensionPaths(resources: ResolvedResource[]) {
  return resources.filter(r => r.enabled && r.metadata.scope === "user")
    .map(({ path }) => path.startsWith("builtin:") ? path : realpathSync(path));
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
  requirePackaged(agentDir, preset?.name);
  if (!preset) return;
  const result: LaunchPlan = {
    fingerprint: fingerprint(preset), launchTools: preset.launchTools,
    launchExtensions: preset.launchExtensions, tags: preset.tags, ruleIds: ruleIds(preset),
  };
  if (!isolated && !preset.allowedExtensions && !preset.disabledExtensions.length) return result;
  const provider = model.split("/")[0];
  const required = providerPaths(provider, providerExtensions);

  // Explicit -e bypasses project trust. Resolve only user resources, without
  // running factories or installing missing packages. Pi's package manager
  // needs the CLI's built-in names to apply the user's +/-builtin: settings.
  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  const [failure] = settingsManager.drainErrors();
  if (failure) throw failure.error;
  const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager, builtinExtensions });
  // The child might install a missing package during discovery, but its
  // extensions would still be absent from an already-built explicit list.
  const resources = await manager.resolve(async () => "error");
  const allowed = extensionAllowed(preset);
  const extensions = userExtensionPaths(resources.extensions).filter(path => {
    if (isSelf(path)) return true;
    if (!allowed(path)) return false;
    if (path.startsWith("builtin:")) return !isolated || (provider === "llama.cpp" && path === "builtin:llama.cpp");
    return !isolated || required.delete(path);
  });
  if (required.size) throw new Error("Provider extension not enabled at user scope or excluded by preset: " + [...required].join(", "));
  if (!extensions.some(isSelf)) {
    throw new Error("Filtered launches require pi-context enabled in user settings.");
  }
  return { ...result, extensions };
}

export function registerLauncher(pi: ExtensionAPI, agentDir: string, catalog: (request?: LaunchRequest) => Promise<Preset[]>, active: () => Preset | undefined) {
  async function plan(request: LaunchRequest) {
    const self = selfPaths(pi);
    return withCurrentLibrary(() => catalog(request), presets => launchPlan(request, agentDir, presets, path => self.has(path)));
  }

  // Reply synchronously with a promise so callers can distinguish an absent
  // extension from a failed lookup.
  pi.events.on("pi-context:presets-v1", data => {
    const { reply } = data as { reply: (names: Promise<string[]>) => void };
    reply(withCurrentLibrary(() => catalog(), presetNames));
  });
  pi.events.on("pi-context:launch-v2", data => {
    const request = data as LaunchRequest;
    request.reply(plan(request));
  });
  pi.events.on("pi-context:active-v1", data => {
    const preset = active();
    if (preset) (data as { reply: (id: string) => void }).reply(fingerprint(preset));
  });
}
