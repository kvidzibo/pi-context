import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Explicitly loaded by the launch CLI even if pi-context itself fails to load.
export default function verify(pi: ExtensionAPI) {
  const expected = process.env.PI_CONTEXT_FINGERPRINT;
  pi.on("input", () => {
    let active: string | undefined;
    pi.events.emit("pi-context:active-v1", { reply(id: string) { active = id; } });
    if (!expected || active !== expected) {
      console.error("Context preset changed or pi-context did not load. Check /pi-context and retry.");
      process.exitCode = 1;
      return { action: "handled" };
    }
  });
}
