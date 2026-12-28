import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { VERSION } from "@earendil-works/pi-coding-agent";

export const manifestName = "pi-context-package.json";

// Pi itself isn't in the package. Stop instead of running it with another version.
export function checkPinnedPi(agentDir: string) {
  const path = join(dirname(agentDir), manifestName);
  if (!existsSync(path)) return;
  const { pi } = JSON.parse(readFileSync(path, "utf8"));
  if (pi !== VERSION) throw new Error(`This package was made for Pi ${pi}, but Pi ${VERSION} is running. Create a new package: ${dirname(path)}`);
}
