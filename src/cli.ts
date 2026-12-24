import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { localPresets, readCatalog } from "./catalog.ts";
import { launchPlan } from "./launch.ts";
import { legacyPreset } from "./roles.ts";

// A CLI installed on PATH and the extension enabled in Pi can be different
// copies. Only consider entry points already discovered at user scope.
function isContext(path: string) {
  if (basename(path) !== "index.ts") return false;
  try {
    return JSON.parse(readFileSync(join(dirname(path), "package.json"), "utf8")).name === "@kvidzibo/pi-context";
  } catch { return false; }
}

export async function launch(args: string[]) {
  const { values: { role, preset, model, "provider-extension": providerExtensions } } = parseArgs({
    args: args.slice(1), options: { preset: { type: "string" }, role: { type: "string" }, model: { type: "string" },
      "provider-extension": { type: "string", multiple: true } },
  });
  if (args[0] !== "launch" || (role === undefined) === (preset === undefined)) {
    throw new Error("Usage: pi-context launch --preset NAME [--model PROVIDER/ID] [--provider-extension PROVIDER=PATH]");
  }
  if (model !== undefined && !/^[^/\s]+\/\S+$/.test(model)) throw new Error("Expected a provider/id model.");
  const agentDir = getAgentDir();
  const presets = localPresets(await readCatalog(join(agentDir, "context-settings.json"), agentDir));
  const name = role === undefined ? preset! : legacyPreset(presets, role);
  const plan = await launchPlan({ cwd: process.cwd(), preset: name, model: model ?? "", providerExtensions }, agentDir, presets, isContext);
  const env = { PI_CONTEXT_PRESET: preset ?? "", PI_CONTEXT_ROLE: role ?? "", PI_CONTEXT_FINGERPRINT: plan?.fingerprint ?? "" };
  if (!plan) return { args: [], env };

  // Keep verification independent of discovery: a missing pi-context must
  // not turn an assigned preset into a normal unfiltered model request.
  const verify = fileURLToPath(new URL("./verify.ts", import.meta.url));
  const options = ["-e", verify];
  if (plan.extensions) options.push("--no-extensions", ...plan.extensions.flatMap(path => ["-e", path]));
  return { args: options, env };
}
