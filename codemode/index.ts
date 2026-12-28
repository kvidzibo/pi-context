import { join, resolve } from "node:path";
import { createCodemodeExtension, getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readCodemodeOnly, shortenTools } from "../src/codemode-only.ts";
import type { Preset } from "../src/preferences.ts";

/** Pi's codemode with a mode per model. Leaves Pi's built-in alone until a model is listed. */
export default function codemode(pi: ExtensionAPI) {
  // Read once: changing the mode of an open session would reset its prompt cache.
  const models = readCodemodeOnly(join(resolve(getAgentDir()), "context-settings.json"));
  if (!models.length) return;
  let only = false;
  // Runs before codemode's own hook, so its prompt section and hidden tools use the same mode.
  pi.on("before_agent_start", (_event, ctx) => {
    only = !!ctx.model && models.includes(ctx.model.provider + "/" + ctx.model.id);
  });
  function preset() {
    let active: Preset | undefined;
    pi.events.emit("pi-context:codemode-v1", { reply(value?: Preset) { active = value; } });
    return active;
  }
  return createCodemodeExtension({
    get mode() { return only ? "only" as const : pi.getSettings().codemode?.mode ?? "on"; },
  })({ ...pi, getAllTools: () => shortenTools(pi.getAllTools(), preset()) });
}
