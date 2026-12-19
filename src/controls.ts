import { stringify } from "yaml";
import { type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { terminalSafe } from "./capture.ts";
import { branches, filterStartup, flatten, exclusionKey, type Branch, type StartupMessage } from "./startup.ts";
import { isExclusion, loadPreferences, savePreferences, type Preset, type Exclusion } from "./preferences.ts";
import { real, currentLoadout } from "./reload.ts";
import { modelRules, currentProfile, provisionalPrompt, replacementSource } from "./models.ts";
import type { Profile } from "./profile.ts";
import { renderBreakdown, startupCosts, type Breakdown } from "./breakdown.ts";
import { startupPanel } from "./tree.ts";
import type { Panel } from "./preview.ts";
import { analyse, removalRequest } from "./provenance.ts";

export const modelKey = (model: ExtensionContext["model"]) => model ? model.provider + "/" + model.id : "";

const STATE = "context-controls";
const SNAPSHOT = "context-startup";
const BREAKDOWN = "pi-context:breakdown";
export function startupControls(pi: ExtensionAPI, settingsPath: string, agentDir: string) {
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
      ctx.ui.setStatus("pi-context-preset", pending() ? "⚠ /pi-context · reload extensions" : active?.name);
    } else if (pending()) console.error("pi-context: preset extension changes need an interactive preset reload.");
    await recount(ctx);
  }
  let showStartup = false;
  let table: { id: string | null; data: Breakdown | (() => Breakdown) } | undefined;
  pi.on("session_start", async (event, ctx) => {
    table = undefined;
    showStartup = ctx.mode === "tui" && event.reason === "startup" && !pi.getSettings().quietStartup;
    loadout = currentLoadout();
    await restore(ctx);
  });
  pi.registerEntryRenderer(BREAKDOWN, (entry, _options, theme) => {
    if (!table || entry.id !== table.id) return;
    if (typeof table.data === "function") table.data = table.data();
    const data = table.data;
    return { render: width => renderBreakdown(data, width, theme), invalidate() {} };
  });
  // Wait for late session_start tool registrations. The standalone manager
  // already prints a table during migration; don't print a second one.
  pi.on("resources_discover", async (_event, ctx) => {
    if (!showStartup) return;
    showStartup = false;
    if (pi.getCommands().some(c => c.source === "extension" && c.name === "pi-extensions")) return;
    // Pi rebuilds its prompt with discovered skills *after* all discovery
    // handlers finish, before rendering the initial transcript. Load files
    // now, then take one synchronous projection at that point. Only an empty
    // marker is persisted; replay never recalculates old tables.
    const profile = await currentProfile(ctx, agentDir, active, base);
    pi.appendEntry(BREAKDOWN);
    table = { id: ctx.sessionManager.getLeafId(), data: () => {
      const { extensions, prompt } = costs(ctx, profile, active);
      return { preset: active?.name ?? "Default", extensions, prompt, pending: pending() };
    } };
  });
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
  pi.on("context_with_system", (event, ctx) => {
    if (!snapshot) {
      const first = event.messages.findIndex((message) => message.role === "user");
      snapshot = structuredClone(event.messages.slice(0, first < 0 ? undefined : first));
      if (forcedOriginal !== undefined && snapshot[0]) {
        snapshot[0].content = forcedOriginal;
        delete snapshot[0].sections;
      }
      pi.appendEntry(SNAPSHOT, snapshot);
      updateStatus(ctx);
    }
    return { messages: filterStartup(event.messages, exclusions(), snapshot) };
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
    return projection(ctx, await currentProfile(ctx, agentDir, preset, base), preset);
  }
  function projection(ctx: ExtensionContext, profile: Profile, preset?: Preset) {
    const prompt = provisionalPrompt(ctx, agentDir, profile, base);
    const names = new Set(pi.getActiveTools());
    const tools = [...pi.getAllTools().filter(t => names.has(t.name)), ...loadout.omitted]
      .filter(t => t.exposure !== "hidden" && (!preset?.disabledExtensions.length || !preset.disabledExtensions.includes(real(t.sourceInfo.path))));
    const custom = initial(ctx, prompt).filter(m => m.role === "custom");
    const roots = branches([{ role: "system", content: prompt,
      toolsAdded: tools.map(({ name, description, parameters }) => ({ name, description, parameters })) }, ...custom]);
    return { profile, roots, tools };
  }
  function costs(ctx: ExtensionContext, profile: Profile, preset?: Preset) {
    const { roots, tools } = projection(ctx, profile, preset);
    return startupCosts(roots, tools, preset?.disabled ?? sessionDisabled, agentDir, profile.replacement?.path);
  }
  async function estimate(ctx: ExtensionContext, preset?: Preset) {
    const profile = await currentProfile(ctx, agentDir, preset, base);
    return { ...costs(ctx, profile, preset), error: profile.rulesError || profile.agentsError };
  }
  async function recount(ctx: ExtensionContext) {
    if (active && ctx.mode === "tui") updateStatus(ctx, (await project(ctx, active)).roots);
    else if (!snapshot && sessionDisabled.length && ctx.mode === "tui") {
      const provisional = provisionalPrompt(ctx, agentDir, await currentProfile(ctx, agentDir, undefined, base), base);
      updateStatus(ctx, branches(initial(ctx, provisional)));
    } else updateStatus(ctx);
  }
  function updateStatus(ctx: ExtensionContext, roots?: Branch[]) {
    if (ctx.mode !== "tui") return;
    const off = new Set(exclusions().map(exclusionKey));
    let count = 0;
    let chars = 0;
    function visit(node: Branch) {
      if (!off.has(exclusionKey(node.exclusion))) return node.children.forEach(visit);
      // A disabled parent already includes its descendants. Unmatched settings never contribute.
      count++;
      chars += node.raw.length;
    }
    if (off.size) (roots ?? branches(initial(ctx))).forEach(visit);
    if (!count) return ctx.ui.setStatus("pi-context", undefined);
    // Pi's four-characters-per-token estimate, including serialized tool declarations.
    const tokens = Math.ceil(chars / 4);
    const saved = tokens < 1000 ? tokens : `${(tokens / 1000).toFixed(1)}k`;
    const theme = ctx.ui.theme;
    ctx.ui.setStatus("pi-context", theme.fg("warning", `󰈉 ${count}`) + " " + theme.fg("success", `−${saved} tok`));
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
    if (!preset && !active) updateStatus(ctx, roots);
    // Start with Pi's structured sections visible, but remember an explicit fold.
    if (!layout.has("initial-layout")) {
      layout.add("initial-layout");
      for (const root of roots) {
        if (root.source === "prompt" && root.children.some(child => child.source === "section:tools")) layout.add(root.id);
      }
    }
    const result = startupPanel(roots, tools, disabled, layout, (changed) => {
      if (preset) return;
      persist();
      if (changed && !active) updateStatus(ctx, roots);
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
