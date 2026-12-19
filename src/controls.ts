import { stringify } from "yaml";
import { type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { allocateImageId, encodeKitty, getCapabilities, Text } from "@earendil-works/pi-tui";
import { terminalSafe } from "./capture.ts";
import { layersPng } from "./layers.ts";
import { branches, filterStartup, flatten, exclusionKey, type Branch, type StartupMessage } from "./startup.ts";
import { isExclusion, loadPreferences, savePreferences, type Preset, type Exclusion } from "./preferences.ts";
import { real, currentLoadout } from "./reload.ts";
import { modelRules, currentProfile, provisionalPrompt, replacementSource } from "./models.ts";
import { startupPanel } from "./tree.ts";
import type { Panel } from "./preview.ts";
import { analyse, removalRequest } from "./provenance.ts";

export const modelKey = (model: ExtensionContext["model"]) => model ? model.provider + "/" + model.id : "";

// Round each projection before comparing, just as the Presets rows do.
export function startupDelta(chars: number, defaultChars: number) {
  const baseline = Math.ceil(defaultChars / 4);
  const difference = Math.ceil(chars / 4) - baseline;
  return { difference, percent: baseline ? Math.round(100 * difference / baseline) : undefined };
}

const STATE = "context-controls";
const SNAPSHOT = "context-startup";
export function startupControls(pi: ExtensionAPI, settingsPath: string, agentDir: string) {
  let layersImage: string | undefined;
  let recountVersion = 0;
  let sessionDisabled: Exclusion[] = [];
  let presets: Preset[] = [];
  let active: Preset | undefined;
  let base: string | undefined;
  const modelSection = /<model>\n[\s\S]*?\n<\/model>/;
  let loadout = currentLoadout();
  const exclusions = () => active?.disabled ?? sessionDisabled;
  modelRules(pi, agentDir, () => active, prompt => { base = prompt; });
  let expanded = new Set<string>();
  let snapshot: StartupMessage[] | undefined;
  let forcedOriginal: string | undefined;
  const persist = () => pi.appendEntry(STATE, { disabled: structuredClone(sessionDisabled), expanded: [...expanded] });
  const warn = (ctx: ExtensionContext, error: unknown) => ctx.ui.notify(terminalSafe(String(error)), "error");

  async function readSettings(ctx: ExtensionContext) {
    const config = await loadPreferences(settingsPath);
    presets = config.presets ?? [];
    if (config.invalidPresets !== undefined) warn(ctx, "Invalid presets in " + settingsPath + ". Using Default until repaired.");
    return config;
  }
  async function restore(ctx: ExtensionContext) {
    sessionDisabled = [];
    presets = [];
    base = undefined;
    expanded = new Set();
    snapshot = undefined;
    forcedOriginal = undefined;
    try { sessionDisabled = (await readSettings(ctx)).disabled; }
    catch (error) { warn(ctx, error); }
    let restored = false;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom") continue;
      if (entry.customType === STATE) {
        const data = entry.data as { disabled?: unknown; expanded?: unknown } | undefined;
        if (Array.isArray(data?.disabled) && data.disabled.every(isExclusion)) {
          sessionDisabled = structuredClone(data.disabled);
          restored = true;
        }
        if (Array.isArray(data?.expanded) && data.expanded.every((value) => typeof value === "string")) expanded = new Set(data.expanded);
      }
      if (entry.customType === SNAPSHOT && Array.isArray(entry.data)) snapshot = structuredClone(entry.data);
    }
    if (!restored) persist();
    await select(ctx);
  }
  function pending() {
    const next = active?.disabledExtensions ?? [];
    return loadout.disabled.some(path => !next.includes(path)) ||
      next.some(path => !loadout.disabled.includes(path) && !loadout.unavailable.includes(path));
  }
  async function select(ctx: ExtensionContext) {
    active = presets.find(p => p.models.includes(modelKey(ctx.model)));
    if (ctx.mode === "tui") {
      ctx.ui.setStatus("pi-context-preset", pending() ? "⚠ /pi-context · reload extensions" : undefined);
    } else if (pending()) console.error("pi-context: preset extension changes need an interactive preset reload.");
    await recount(ctx);
  }
  pi.on("session_start", async (_event, ctx) => { loadout = currentLoadout(); await restore(ctx); });
  pi.on("session_tree", async (_event, ctx) => restore(ctx));
  pi.on("model_select", async (_event, ctx) => {
    // getSystemPrompt() can still include the last run's preset. Keep the
    // pre-hook copy for comparisons but refresh Pi's model identity.
    const section = base && ctx.getSystemPrompt().match(modelSection)?.[0];
    if (base && section) base = base.replace(modelSection, () => section);
    try { await readSettings(ctx); }
    catch (error) { warn(ctx, error); }
    await select(ctx);
  });
  pi.on("before_agent_start", (event) => {
    // Pi reapplies forced prompts after context_with_system, so filter the override too.
    forcedOriginal = event.systemPromptOptions.forceSystemPrompt;
    if (forcedOriginal !== undefined) {
      event.systemPromptOptions.forceSystemPrompt = filterStartup([{ role: "system", content: forcedOriginal }], exclusions())[0].content;
    }
  });
  pi.on("context_with_system", async (event, ctx) => {
    const firstCapture = !snapshot;
    if (firstCapture) {
      const first = event.messages.findIndex((message) => message.role === "user");
      snapshot = structuredClone(event.messages.slice(0, first < 0 ? undefined : first));
      if (forcedOriginal !== undefined && snapshot[0]) {
        snapshot[0].content = forcedOriginal;
        delete snapshot[0].sections;
      }
      pi.appendEntry(SNAPSHOT, snapshot);
    }
    // A later model selection or a failed footer projection must not change this request.
    const messages = filterStartup(event.messages, exclusions(), snapshot);
    if (firstCapture) await recount(ctx).catch(error => warn(ctx, error));
    return { messages };
  });
  pi.registerEntryRenderer<{ report: string }>("context-analysis", (entry, _options, theme) =>
    new Text(theme.fg("dim", (entry.data?.report ?? "").split("\n").map(terminalSafe).join("\n")), 1, 0));

  function initial(ctx: ExtensionContext, provisional?: string): StartupMessage[] {
    if (snapshot) return snapshot;
    const messages: StartupMessage[] = [];
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "message" && entry.message.role === "user") break;
      if (entry.type === "message" && entry.message.role === "system") messages.push(entry.message);
      if (entry.type === "custom_message") messages.push({ role: "custom", customType: entry.customType, content: entry.content, timestamp: new Date(entry.timestamp).getTime() });
    }
    if (messages.some((message) => message.role === "system")) return messages;
    const active = new Set(pi.getActiveTools());
    return [{ role: "system", content: provisional ?? ctx.getSystemPrompt(), toolsAdded: pi.getAllTools().filter((tool) => active.has(tool.name) && tool.exposure !== "hidden")
      .map(({ name, description, parameters }) => ({ name, description, parameters })) }, ...messages];
  }
  // All alternatives use the same live project, prompt and tool inventory.
  // Never compare an old session snapshot against a new preset projection.
  async function project(ctx: ExtensionContext, preset?: Preset) {
    const profile = await currentProfile(ctx, agentDir, preset, base);
    const prompt = provisionalPrompt(ctx, agentDir, profile, base);
    const names = new Set(pi.getActiveTools());
    const tools = [...pi.getAllTools().filter(t => names.has(t.name)), ...loadout.omitted]
      .filter(t => t.exposure !== "hidden" && (!preset?.disabledExtensions.length || !preset.disabledExtensions.includes(real(t.sourceInfo.path))));
    const custom = initial(ctx, prompt).filter(m => m.role === "custom");
    const roots = branches([{ role: "system", content: prompt,
      toolsAdded: tools.map(({ name, description, parameters }) => ({ name, description, parameters })) }, ...custom]);
    return { profile, roots, tools };
  }
  async function estimate(ctx: ExtensionContext, preset?: Preset) {
    const { roots, profile } = await project(ctx, preset);
    return { ...cost(roots, preset?.disabled ?? sessionDisabled), error: profile.rulesError || profile.agentsError };
  }
  function cost(roots: Branch[], disabled: Exclusion[]) {
    const off = new Set(disabled.map(exclusionKey));
    function removed(node: Branch): number {
      return off.has(exclusionKey(node.exclusion)) ? node.raw.length : node.children.reduce((sum, child) => sum + removed(child), 0);
    }
    let instructions = 0, declarations = 0, messages = 0;
    for (const root of roots) {
      const size = root.raw.length - removed(root);
      if (root.source.startsWith("tool:")) declarations += size;
      else if (root.source.startsWith("message:")) messages += size;
      else instructions += size;
    }
    return { chars: instructions + declarations + messages, instructions, declarations, messages };
  }
  async function recount(ctx: ExtensionContext, roots?: Branch[]) {
    const version = ++recountVersion;
    if (ctx.mode !== "tui") return;
    const preset = active;
    if (preset) {
      const [current, baseline] = await Promise.all([estimate(ctx, preset), estimate(ctx)]);
      if (version !== recountVersion) return;
      return showDelta(ctx, preset.name, startupDelta(current.chars, baseline.chars));
    }
    if (!sessionDisabled.length) return ctx.ui.setStatus("pi-context", undefined);
    if (!roots && !snapshot) {
      const profile = await currentProfile(ctx, agentDir, undefined, base);
      if (version !== recountVersion) return;
      roots = branches(initial(ctx, provisionalPrompt(ctx, agentDir, profile, base)));
    }
    // Default has no preset to compare against. Show only effective session
    // exclusions, relative to this same startup before filtering.
    const startup = roots ?? branches(initial(ctx));
    const original = startup.reduce((sum, root) => sum + root.raw.length, 0);
    const { chars } = cost(startup, sessionDisabled);
    if (chars === original) return ctx.ui.setStatus("pi-context", undefined);
    // Like the Startup tab, round the removed text once, not each side separately.
    const saved = original - chars;
    showDelta(ctx, "Default", { difference: -Math.ceil(saved / 4), percent: Math.round(-100 * saved / original) });
  }
  function showDelta(ctx: ExtensionContext, name: string, { difference, percent }: ReturnType<typeof startupDelta>) {
    const signed = (n: number) => (n < 0 ? "−" : n > 0 ? "+" : "") + Math.abs(n).toLocaleString("en-US");
    const value = signed(difference) + " tok" + (percent === undefined ? "" : " (" + signed(percent) + "%)");
    const theme = ctx.ui.theme;
    const color = difference < 0 ? "success" : difference > 0 ? "warning" : "muted";
    let icon = theme.fg("warning", "󰌨");
    if (getCapabilities().images === "kitty") {
      // Reserve two cells without moving the cursor twice. Pi folds ordinary spaces in statuses.
      layersImage ??= encodeKitty(layersPng, { columns: 2, rows: 1, imageId: allocateImageId(), moveCursor: false });
      icon = layersImage + "\u00a0\u00a0";
    }
    ctx.ui.setStatus("pi-context", icon + " " + name + " " + theme.fg(color, value));
  }

  async function sessionView(ctx: ExtensionCommandContext) {
    const profile = await currentProfile(ctx, agentDir);
    const prompt = snapshot ? undefined : provisionalPrompt(ctx, agentDir, profile, base);
    return { profile, roots: branches(initial(ctx, prompt)), tools: pi.getAllTools() };
  }
  async function panel(ctx: ExtensionCommandContext, finish: () => void, preset?: Preset, folds?: Set<string>): Promise<Panel> {
    const disabled = preset?.disabled ?? sessionDisabled;
    const layout = folds ?? expanded;
    const { profile, roots, tools } = preset ? await project(ctx, preset) : await sessionView(ctx);
    const replacement = replacementSource(agentDir, profile, roots);
    if (!preset) await recount(ctx, roots);
    // Start with Pi's structured sections visible, but remember an explicit fold.
    if (!layout.has("initial-layout")) {
      layout.add("initial-layout");
      for (const root of roots) {
        if (root.source === "prompt" && root.children.some(child => child.source === "section:tools")) layout.add(root.id);
      }
    }
    const result = startupPanel(roots, tools, disabled, layout, () => {
      if (!preset) persist();
    }, !preset && !!snapshot, replacement);
    if (preset) return result;
    result.actions = async () => {
      const actions = ["Save exclusions for Default", "Analyse disabled lines", "Ask model to remove"];
      const action = await ctx.ui.select(`Exclusions · ${disabled.length} disabled`, actions);
      if (!action) return;
      if (!disabled.length) { ctx.ui.notify("No disabled branches.", "info"); return; }
      if (action === actions[0]) {
        if (await ctx.ui.confirm("Save exclusions for Default?", `Save ${disabled.length} exact exclusions to ${settingsPath}? New sessions will reuse them. Source files are not edited.`)) {
          await savePreferences(settingsPath, disabled);
          ctx.ui.notify("Disabled context saved for new sessions.", "info");
        }
        return;
      }
      const known = new Set(flatten(roots).map((node) => exclusionKey(node.exclusion)));
      const report = (await analyse(disabled, ctx.getSystemPromptOptions(), pi.getAllTools(), replacement)).map((item, index) => ({
        ...item, startupMatch: known.has(exclusionKey(disabled[index])) ? "exact" : "unmatched — source changed or unavailable",
      }));
      if (action === actions[1]) {
        pi.appendEntry("context-analysis", { report: stringify(report, { lineWidth: 0 }) });
      } else if (await ctx.ui.confirm("Ask model to remove?", "This starts a model request with the disabled text as evidence and asks it to edit the authoritative source files. Continue?")) {
        pi.sendUserMessage(removalRequest(report));
        finish();
      }
    };
    return result;
  }
  return {
    panel, estimate, pending,
    get loadout() { return loadout; },
    get active() { return active; },
    get presets() { return presets; },
    get sessionDisabled() { return sessionDisabled; },
    async refresh(ctx: ExtensionContext) {
      await readSettings(ctx);
      await select(ctx);
    },
    async commit(ctx: ExtensionContext, next: Preset[]) {
      await savePreferences(settingsPath, [], undefined, { previous: presets, next });
      presets = next;
      await select(ctx);
    },
  };
}
