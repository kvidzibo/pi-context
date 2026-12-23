import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { DefaultPackageManager, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bundledTexts } from "./instructions.ts";
import type { Preset } from "./preferences.ts";
import { real, selfPaths } from "./reload.ts";
import { roleKey, selectPreset } from "./roles.ts";

interface LaunchPlan {
  fingerprint: string;
  extensions?: string[];
  reviewMethodology?: "replace";
}

interface LaunchRequest {
  role: string;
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

function hasReviewChecks(preset: Preset) {
  const checks = bundledTexts(preset.bundledRules?.filter(id => id.startsWith("reviewer/")) ?? []);
  // Startup exclusions can hide individual bullets or a whole model_rules section.
  // The final worker prompt isn't available here, so err on the side of keeping defaults.
  return checks.some(check => !preset.disabled.some(({ source, text }) =>
    (source === "prompt" || source === "section:model_rules") && text.includes("- " + check)));
}

export async function launchPlan({ role, model, cwd, providerExtensions = [] }: Omit<LaunchRequest, "reply">, agentDir: string,
  presets: Preset[], isSelf: (path: string) => boolean): Promise<LaunchPlan | undefined> {
  const preset = selectPreset(presets, model, role);
  const isolated = preset?.launchExtensions === "providers";
  if (providerExtensions.length && (!isolated || !model)) {
    throw new Error("--provider-extension requires a provider-only preset and a provider/id model.");
  }
  if (!preset) return;
  const result: LaunchPlan = { fingerprint: fingerprint(preset) };
  // Discovery can load standalone pi-model-rules, which takes over instruction injection.
  if (isolated && role === "pi-review" && preset.models.includes(roleKey(role)) &&
      preset.reviewMethodology === "replace" && hasReviewChecks(preset)) {
    result.reviewMethodology = "replace";
  }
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
