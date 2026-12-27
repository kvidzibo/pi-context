import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// CLI plans belong to this Pi process, including /reload, not to ordinary Pi
// workers started by its shell. Separate extension loaders share the process.
const key = Symbol.for("pi-context:cli-launch");
type LaunchEnv = { PI_CONTEXT_PRESET?: string; PI_CONTEXT_FINGERPRINT?: string };
const host = process as NodeJS.Process & { [key]?: LaunchEnv };

export function launchEnvironment(): LaunchEnv {
  return host[key] ?? process.env;
}

// Explicitly loaded by the launch CLI even if pi-context itself fails to load.
export default function verify(pi: ExtensionAPI) {
  const { PI_CONTEXT_PRESET, PI_CONTEXT_FINGERPRINT } = launchEnvironment();
  host[key] = { PI_CONTEXT_PRESET, PI_CONTEXT_FINGERPRINT };
  delete process.env.PI_CONTEXT_PRESET;
  delete process.env.PI_CONTEXT_FINGERPRINT;
  pi.on("input", () => {
    let active: string | undefined;
    pi.events.emit("pi-context:active-v1", { reply(id: string) { active = id; } });
    if (!PI_CONTEXT_FINGERPRINT || active !== PI_CONTEXT_FINGERPRINT) {
      console.error("Context preset changed or pi-context did not load. If Pi Context was updated, run /reload in the parent session. Otherwise check /pi-context. Then retry.");
      process.exitCode = 1;
      return { action: "handled" };
    }
  });
}
