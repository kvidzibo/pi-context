import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import {
  createAgentSessionFromServices, createAgentSessionServices, createEventBus, DefaultPackageManager, getAgentDir, SessionManager, SettingsManager,
  type ExtensionCommandContext, type InlineExtension, type LoadExtensionsResult,
} from "@earendil-works/pi-coding-agent";
import { requestText } from "./capture.ts";
import { namedPreset, presetNames, readCatalog, unlessUnused } from "./catalog.ts";
import { readCodemodeOnly } from "./codemode-only.ts";
import { startupContext } from "./projection.ts";
import { isContext } from "./cli.ts";
import { userExtensionPaths } from "./launch.ts";
import { requirePackaged } from "./pinned.ts";
import { extensionAllowed } from "./reload.ts";

// In print mode Pi's built-in /mcp status command waits for background tool
// registration. Call only that handler, never a replacement or the prompt pipeline.
async function waitForMcp(loaded: LoadExtensionsResult, ctx: ExtensionCommandContext, warnings: string[]) {
  const status = loaded.extensions.find(e => e.path === "builtin:mcp")?.commands.get("mcp");
  if (!status) return;
  function notify(message: string) {
    // Don't copy server stderr or configuration values into the projection.
    if (/^config error:/m.test(message)) warnings.push("Invalid MCP configuration. Check pi mcp list.");
    for (const [line] of message.matchAll(/^[\w-]+: (?:failed|needs sign-in|disconnected|starting)/gm)) {
      warnings.push("MCP server " + line + ". Some tools may be missing.");
    }
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      status.handler("", { ...ctx, ui: { ...ctx.ui, notify } }),
      new Promise<void>(resolve => {
        timer = setTimeout(() => {
          warnings.push("MCP startup exceeded 10 seconds. Some tools may be missing.");
          resolve();
        }, 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function choosePreset(names: string[]) {
  console.error("Export unredacted startup context as Normalized YAML");
  names.forEach((name, i) => console.error(`  ${i + 1}. ${name}`));
  process.stderr.write("Preset number (Enter to cancel): ");
  const lines = createInterface({ input: process.stdin, terminal: false });
  try {
    for await (const line of lines) {
      const value = line.trim();
      if (!value) return;
      const name = names[Number(value) - 1];
      if (/^\d+$/.test(value) && name) return name;
      process.stderr.write(`Choose 1–${names.length} (Enter to cancel): `);
    }
    throw new Error("No selection. Use --preset NAME for non-interactive export.");
  } finally {
    lines.close();
  }
}

export async function exportContext(args: string[], extensionFactories: InlineExtension[]) {
  const { values: { preset: requested, model, output } } = parseArgs({ args, options: {
    preset: { type: "string" }, model: { type: "string" }, output: { type: "string" },
  } });
  if (output !== undefined) {
    if (!/\.ya?ml$/i.test(output)) throw new Error("Use a new .yml or .yaml file.");
    if (existsSync(output)) throw new Error("File already exists: " + output);
  }
  const ref = model === undefined ? undefined : /^([^/\s]+)\/(\S+)$/.exec(model);
  if (ref === null) throw new Error("Expected a provider/id model.");
  const cwd = process.cwd(), agentDir = resolve(getAgentDir());
  const { presets } = await readCatalog(join(agentDir, "context-settings.json"), agentDir, unlessUnused(requested));
  const name = requested ?? await choosePreset(presetNames(presets));
  if (name === undefined) return;
  const preset = namedPreset(presets, name);
  requirePackaged(agentDir, name);

  // Explicit paths bypass trust. Resolve only enabled user resources, and omit disabled
  // extensions before any factory can register hooks. Never persist session settings.
  const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  const [failure] = settings.drainErrors();
  if (failure) throw failure.error;
  const settingsManager = SettingsManager.inMemory(settings.getGlobalSettings(), { projectTrusted: false });
  const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager,
    builtinExtensions: extensionFactories.flatMap(e => typeof e !== "function" && e.builtin ? [e.name] : []) });
  const { extensions } = await manager.resolve(async () => "skip");
  const allowed = extensionAllowed(preset);
  const additionalExtensionPaths = userExtensionPaths(extensions).filter(path => allowed(path) || isContext(path));
  const events = createEventBus();
  const services = await createAgentSessionServices({ cwd, agentDir, settingsManager,
    resourceLoaderOptions: { eventBus: events, noExtensions: true, additionalExtensionPaths, extensionFactories } });
  const { modelRuntime, resourceLoader } = services;
  try {
    // Registering a provider starts a refresh Pi doesn't await. It can supersede the one Pi does await,
    // leaving models or auth unloaded. Refresh again before selecting a model.
    await modelRuntime.refresh({ allowNetwork: false });
    const selected = ref && modelRuntime.getModel(ref[1], ref[2]);
    if (ref && !selected) throw new Error("Unknown model: " + model);
    const { session, modelFallbackMessage } = await createAgentSessionFromServices({
      services, model: selected, sessionManager: SessionManager.inMemory(cwd),
    });
    try {
      const loaded = resourceLoader.getExtensions();
      const warnings = [
        ...services.diagnostics.map(d => d.message),
        ...loaded.errors.map(e => `${e.path}: ${e.error}`),
        ...(loaded.warnings ?? []).map(e => `${e.path}: ${e.warning}`),
      ];
      if (modelFallbackMessage) warnings.push(modelFallbackMessage);
      session.agent.streamFunction = () => { throw new Error("Cannot run a model during context export."); };
      await session.bindExtensions({ mode: "print", onError: e => warnings.push(`${e.extensionPath}: ${e.error}`) });
      const ctx = session.extensionRunner.createCommandContext();
      await waitForMcp(loaded, ctx, warnings);
      const data = await startupContext({ ...loaded.runtime, events }, ctx, agentDir, preset, { codemodeOnly: readCodemodeOnly(join(agentDir, "context-settings.json")) });
      data.warnings.push(...warnings);
      const yaml = requestText(data, "Normalized YAML");
      if (!output) return yaml;
      await writeFile(output, yaml, { mode: 0o600, flag: "wx" });
    } finally {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    }
  } finally {
    if ("dispose" in modelRuntime && typeof modelRuntime.dispose === "function") await modelRuntime.dispose();
  }
}
