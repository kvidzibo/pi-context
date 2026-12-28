import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { VERSION } from "@earendil-works/pi-coding-agent";

export const manifestName = "pi-context-package.json";

function readPackage(agentDir: string): { path: string; pi: string; presets: string[] } | undefined {
  const path = join(dirname(agentDir), manifestName);
  return existsSync(path) ? { ...JSON.parse(readFileSync(path, "utf8")), path } : undefined;
}

// Default can assign any preset and use any extension, so a package made for other presets can't provide it.
export function requirePackagedDefault(agentDir: string) {
  const made = readPackage(agentDir);
  if (made && !made.presets.includes("Default")) throw new Error(`Default isn't in this package. Create one with --preset Default: ${dirname(made.path)}`);
}

// Pi itself isn't in the package. Stop instead of running it with another version.
export function checkPinnedPi(agentDir: string) {
  const made = readPackage(agentDir);
  if (made && made.pi !== VERSION) throw new Error(`This package was made for Pi ${made.pi}, but Pi ${VERSION} is running. Create a new package: ${dirname(made.path)}`);
}
