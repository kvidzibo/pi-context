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

export function workerRule({ path, metadata }: ResolvedResource) {
  if (metadata.origin === "package") {
    // Local checkouts, git and pinned npm packages can all have different paths.
    if (!metadata.packageRoot) return;
    try {
      const { name } = JSON.parse(readFileSync(join(metadata.packageRoot, "package.json"), "utf8"));
      if (name === "pi-claude-bridge") return "claude-bridge";
      if (parentPackages.has(name)) return "parent";
    } catch { /* Never drop an unidentified extension. */ }
  }
  if (metadata.origin !== "top-level" || basename(dirname(path)) !== "extensions") return;
  const file = basename(path);
  if (file === "pi-local.ts") return "local-auto";
  if (parentFiles.has(file)) return "parent";
}

export function workerExclusions(resources: ResolvedResource[], model?: string) {
  const provider = model?.split("/")[0];
  // Use the same real paths as the Extensions editor, in stable fingerprint order.
  const disabled = new Set<string>();
  for (const resource of resources) {
    if (!resource.enabled || resource.metadata.scope !== "user") continue;
    const rule = workerRule(resource);
    if (rule === "parent" || (rule && provider && rule !== provider)) disabled.add(real(resource.path));
  }
  return [...disabled].sort();
}
