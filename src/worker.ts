import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ResolvedResource } from "@earendil-works/pi-coding-agent";
import { real } from "./reload.ts";

const parentPackages = new Set([
  "@kvidzibo/pi-child", "@kvidzibo/pi-review", "@kvidzibo/pi-afterword", "@kvidzibo/pi-browser-connect",
]);
const parentFiles = new Set([
  "pinote.ts", "git-update.ts", "reload-all.ts", "fork-pane.ts", "kitty-links.ts", "primary-selection.ts",
  "completion-bell.ts", "session-id-footer.ts", "codex-speed.ts",
]);

function omit({ path, metadata }: ResolvedResource, provider?: string) {
  if (metadata.origin === "package") {
    // Local checkouts, git and pinned npm packages can all have different paths.
    if (!metadata.packageRoot) return false;
    try {
      const { name } = JSON.parse(readFileSync(join(metadata.packageRoot, "package.json"), "utf8"));
      return parentPackages.has(name) || (name === "pi-claude-bridge" && provider && provider !== "claude-bridge");
    } catch { return false; } // Never drop an unidentified extension.
  }
  if (metadata.origin !== "top-level" || basename(dirname(path)) !== "extensions") return false;
  const file = basename(path);
  return parentFiles.has(file) || (file === "pi-local.ts" && provider && provider !== "local-auto");
}

export function workerExclusions(resources: ResolvedResource[], model?: string) {
  const provider = model?.split("/")[0];
  // Use the same real paths as the Extensions editor, in stable fingerprint order.
  return [...new Set(resources.filter(r => r.enabled && r.metadata.scope === "user" && omit(r, provider))
    .map(r => real(r.path)))].sort();
}
