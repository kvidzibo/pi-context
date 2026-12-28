import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { VERSION } from "@earendil-works/pi-coding-agent";

export const manifestName = "pi-context-package.json";

function readPackage(agentDir: string): { path: string; pi: string; presets: string[] } | undefined {
  if (!existsSync(agentDir)) return;
  const path = join(dirname(realpathSync(agentDir)), manifestName);
  return existsSync(path) ? { ...JSON.parse(readFileSync(path, "utf8")), path } : undefined;
}

// Other presets, including Default and bundled ones, can use extensions that weren't copied. A package made with Default has them all.
export function requirePackaged(agentDir: string, name = "Default") {
  const made = readPackage(agentDir);
  if (made && !made.presets.includes("Default") && !made.presets.includes(name)) {
    throw new Error(`${name} isn't in this package. Create one with --preset ${JSON.stringify(name)}: ${dirname(made.path)}`);
  }
}

// Pi itself isn't in the package. Stop instead of running it with another version.
export function checkPinnedPi(agentDir: string) {
  const made = readPackage(agentDir);
  if (made && made.pi !== VERSION) throw new Error(`This package was made for Pi ${made.pi}, but Pi ${VERSION} is running. Create a new package: ${dirname(made.path)}`);
}
