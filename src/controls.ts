import { stringify } from "yaml";
import { type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { terminalSafe } from "./capture.ts";
import { createFooter } from "./footer.ts";
import { branches, filterStartup, flatten, exclusionKey, type StartupMessage } from "./startup.ts";
import { savePreferences, type Preset } from "./preferences.ts";
import { fingerprint, registerLauncher } from "./launch.ts";
import { selectPreset } from "./roles.ts";
import { readCatalog } from "./catalog.ts";
import { stored } from "./links.ts";
import { withOutputLimit } from "./codemode.ts";
import { real, currentLoadout } from "./reload.ts";
import { loadToggles } from "./toggle.ts";
import { modelRules, currentProfile, provisionalPrompt, replacementSource } from "./models.ts";
import type { Profile } from "./profile.ts";
import { renderBreakdown, startupCosts, type Breakdown } from "./breakdown.ts";
import { startupPanel } from "./tree.ts";
import { applyDescriptions, descriptionFor } from "./descriptions.ts";
import { confirmAction, type Panel } from "./preview.ts";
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
const BREAKDOWN = "pi-context:breakdown";
const FOOTER = "pi-context-footer";
export function startupControls(pi: ExtensionAPI, settingsPath: string, agentDir: string) {
  const footer = createFooter(settingsPath);
  pi.on("turn_end", footer.refreshUsage);
  pi.on("agent_settled", footer.refreshUsage);
  pi.on("session_compact", footer.refreshUsage);
  let recountVersion = 0;
  pi.on("session_shutdown", (_event, ctx) => {
    recountVersion++;
    footer.shutdown();
    if (ctx.mode === "tui") ctx.ui.setWidget(FOOTER, undefined);
  });
  let showSnapshot = false;
  let presets: Preset[] = [];
  let bundles = new Map<string, string>();
  const isBundled = (p: Preset) => bundles.has(p.name);
  const local = (list: Preset[]) => list.filter(p => !isBundled(p));
  const bundleId = (p: Preset) => bundles.get(p.name);
  function bundle(id: string) {
    const base = presets.find(p => bundleId(p) === id);
    if (!base) throw new Error("Missing bundled preset: " + id);
    return base;
  }
  const assignments = (list: Preset[]) => Object.fromEntries(list.filter(p => isBundled(p) && p.models.length)
    .map(p => [bundles.get(p.name)!, p.models]));
  let active: Preset | undefined;
  let base: string | undefined;
  const modelSection = /<model>\n[\s\S]*?\n<\/model>/;
  let loadout = currentLoadout();
  modelRules(pi, agentDir, () => active, prompt => { base = prompt; });
  let expanded = new Set<string>();
  let snapshot: StartupMessage[] | undefined;
  let forcedOriginal: string | undefined;
  const persist = () => pi.appendEntry(STATE, { expanded: [...expanded] });
  const warn = (ctx: ExtensionContext, error: unknown) => ctx.ui.notify(terminalSafe(String(error)), "error");

  const notified = new Set<string>();
  async function readSettings(ctx: ExtensionContext) {
    const catalog = await readCatalog(settingsPath, agentDir, message => warn(ctx, message), (name, pending) => {
      const key = JSON.stringify([name, pending]);
      if (notified.has(key)) return;
      notified.add(key);
      const notice = `${name}: ${pending.length} instruction update${pending.length === 1 ? "" : "s"} held back. Open Presets → a → Review updates.`;
      if (ctx.hasUI || ctx.mode === "tui") ctx.ui.notify(notice, "warning"); else console.error(notice);
    });
    ({ presets, bundles } = catalog);
    footer.configure(catalog.footer);
  }
  registerLauncher(pi, agentDir, async () => (await readCatalog(settingsPath, agentDir)).presets, () => active);
  const role = process.env.PI_CONTEXT_ROLE;
  const launched = process.env.PI_CONTEXT_FINGERPRINT;
  async function restore(ctx: ExtensionContext, startup = false) {
    presets = [];
    footer.configure();
    base = undefined;
    expanded = new Set();
    snapshot = undefined;
    forcedOriginal = undefined;
    try { await readSettings(ctx); }
    catch (error) { warn(ctx, error); }
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom") continue;
      if (entry.customType === STATE) {
        // Older entries also stored session exclusions. Only named presets filter startup.
        const data = entry.data as { expanded?: unknown } | undefined;
        if (Array.isArray(data?.expanded) && data.expanded.every((value) => typeof value === "string")) expanded = new Set(data.expanded);
      }
      if (entry.customType === SNAPSHOT && Array.isArray(entry.data)) snapshot = structuredClone(entry.data);
    }
    // Snapshot at startup, not when the menu opens: saving global filters
    // doesn't unload anything from a running session. Explicit -e can still
    // expose a globally disabled extension's commands or tools.
    if (startup && presets.some(p => p.disabledExtensions.length)) {
      try {
        const { resources } = await loadToggles(ctx.cwd, agentDir);
        const off = new Set(resources.filter(r => !r.enabled).map(r => real(r.path)));
        for (const item of [...pi.getCommands(), ...pi.getAllTools()]) off.delete(real(item.sourceInfo.path));
        loadout.unavailable = [...new Set([...loadout.unavailable, ...off])];
      } catch (error) { warn(ctx, error); }
    }
    await select(ctx);
  }
  function pending() {
    const next = active?.disabledExtensions ?? [];
    return loadout.disabled.some(path => !next.includes(path)) ||
      next.some(path => !loadout.disabled.includes(path) && !loadout.unavailable.includes(path));
  }
  async function select(ctx: ExtensionContext) {
    active = selectPreset(presets, modelKey(ctx.model), role);
    if (launched && active && launched === fingerprint(active)) {
      loadout = { disabled: active.disabledExtensions, unavailable: [], omitted: [] };
    }
    if (ctx.mode === "tui") {
      ctx.ui.setStatus("pi-context-preset", pending() ? "⚠ /pi-context · reload extensions" : undefined);
    } else if (pending()) console.error("pi-context: preset extension changes need an interactive preset reload.");
    await recount(ctx);
  }
  let showStartup = false;
  let table: { id: string | null; data: Breakdown | (() => Breakdown) } | undefined;
  pi.on("session_start", async (event, ctx) => {
    footer.start();
    if (ctx.mode === "tui") {
      ctx.ui.setWidget(FOOTER, tui => footer.clicks(tui, () => {
        // Only dispatch a registered command: never submit a prompt on a missing or ambiguous name.
        if (pi.getCommands().some(c => c.source === "extension" && c.name === "pi-context")) {
          pi.sendUserMessage("/pi-context live", { expandPromptTemplates: true });
        }
      }), { placement: "belowEditor" });
    }
    table = undefined;
    showStartup = ctx.mode === "tui" && event.reason === "startup" && !pi.getSettings().quietStartup;
    loadout = currentLoadout();
    await restore(ctx, true);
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
  pi.on("tool_call", (event) => {
    const limit = active?.codemode?.maxOutputTokens;
    if (limit === undefined || event.toolName !== "codemode" || typeof event.input.code !== "string") return;
    if (pi.getAllTools().find(t => t.name === "codemode")?.sourceInfo.path !== "builtin:codemode") return;
    event.input.code = withOutputLimit(event.input.code, limit);
  });
  pi.on("before_agent_start", (event) => {
    // Pi reapplies forced prompts after context_with_system, so filter the override too.
    forcedOriginal = event.systemPromptOptions.forceSystemPrompt;
    if (forcedOriginal !== undefined && active?.disabled.length) {
      event.systemPromptOptions.forceSystemPrompt = filterStartup([{ role: "system", content: forcedOriginal }], active.disabled)[0].content;
    }
  });
  function applyPreset<T extends StartupMessage>(input: T[]) {
    const filtered = filterStartup(input, active?.disabled ?? [], snapshot);
    return active?.descriptions?.length ? applyDescriptions(filtered, pi.getAllTools(), active.descriptions) : filtered;
  }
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
    const messages = applyPreset(event.messages);
    if (firstCapture) await recount(ctx).catch(error => warn(ctx, error));
    return { messages };
  });
  pi.registerEntryRenderer<{ report: string }>("context-analysis", (entry, _options, theme) =>
    new Text(theme.fg("dim", (entry.data?.report ?? "").split("\n").map(terminalSafe).join("\n")), 1, 0));

  function startupMessages(ctx: ExtensionContext): StartupMessage[] {
    if (snapshot) return snapshot.filter(m => m.role === "custom");
    const messages: StartupMessage[] = [];
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "message" && entry.message.role === "user") break;
      if (entry.type === "custom_message") messages.push({ role: "custom", customType: entry.customType, content: entry.content, timestamp: new Date(entry.timestamp).getTime() });
    }
    return messages;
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
    const descriptions = new Map<string, string>();
    if (preset?.descriptions?.length) {
      for (const tool of tools) {
        const text = descriptionFor(tool, preset.descriptions);
        if (text !== undefined) descriptions.set(tool.name, text);
      }
    }
    const roots = branches([{ role: "system", content: prompt,
      toolsAdded: tools.map(({ name, description, parameters }) => ({ name, description, parameters })) }, ...startupMessages(ctx)], descriptions);
    return { profile, roots, tools };
  }
  function costs(ctx: ExtensionContext, profile: Profile, preset?: Preset) {
    const { roots, tools } = projection(ctx, profile, preset);
    return startupCosts(roots, tools, preset?.disabled ?? [], agentDir, profile.replacement?.path);
  }
  async function estimate(ctx: ExtensionContext, preset?: Preset) {
    const profile = await currentProfile(ctx, agentDir, preset, base);
    return { ...costs(ctx, profile, preset), error: profile.rulesError || profile.agentsError };
  }
  async function recount(ctx: ExtensionContext) {
    const version = ++recountVersion;
    if (ctx.mode !== "tui") return;
    const preset = active;
    if (!preset) return footer.update(ctx);
    const [current, baseline] = await Promise.all([
      currentProfile(ctx, agentDir, preset, base), currentProfile(ctx, agentDir, undefined, base),
    ]);
    // Projection reads Pi's context and tool registry, both invalid after shutdown.
    if (version !== recountVersion) return;
    const delta = startupDelta(costs(ctx, current, preset).chars, costs(ctx, baseline).chars);
    footer.update(ctx, { name: preset.name, ...delta });
  }

  async function panel(ctx: ExtensionCommandContext, finish: () => void, preset?: Preset, folds?: Set<string>): Promise<Panel> {
    const layout = folds ?? expanded;
    // A captured prompt may contain another preset's rules or global instructions.
    // Never use it as the Default projection.
    const captured = !preset && showSnapshot && snapshot;
    const { profile, roots, tools } = captured
      ? { profile: undefined, roots: branches(captured), tools: pi.getAllTools() }
      : await project(ctx, preset);
    const replacement = profile && replacementSource(agentDir, profile, roots);
    // Start with Pi's structured sections visible, but remember an explicit fold.
    if (!layout.has("initial-layout")) {
      layout.add("initial-layout");
      for (const root of roots) {
        if (root.source === "prompt" && root.children.some(child => child.source === "section:tools")) layout.add(root.id);
      }
    }
    const result = startupPanel(roots, tools, preset?.disabled, layout, () => {
      if (!preset) persist();
    }, !!captured, replacement, preset);
    if (!preset) {
      result.note = captured ? "Session snapshot, not the Default baseline."
        : "Read-only baseline. Save a named copy to customize it.";
      result.actionsLabel = captured ? "Default" : "snapshot";
      if (snapshot) result.actions = () => { showSnapshot = !showSnapshot; };
      return result;
    }
    result.actionsLabel = "exclusions";
    const disabled = preset.disabled;
    result.actions = async () => {
      const actions = ["Analyse disabled lines  ·  add a local report to this session", "Ask model to edit source files…"];
      const action = await ctx.ui.select(`${preset.name}  /  Exclusions · ${disabled.length} disabled`, actions);
      if (!action) return;
      if (!disabled.length) { ctx.ui.notify("No disabled branches.", "info"); return; }
      const known = new Set(flatten(roots).map((node) => exclusionKey(node.exclusion)));
      const report = (await analyse(disabled, ctx.getSystemPromptOptions(), pi.getAllTools(), replacement)).map((item, index) => ({
        ...item, startupMatch: known.has(exclusionKey(disabled[index])) ? "exact" : "unmatched — source changed or unavailable",
      }));
      if (action === actions[0]) {
        pi.appendEntry("context-analysis", { report: stringify(report, { lineWidth: 0 }) });
      } else if (await confirmAction(ctx, "Send excluded text to the model?\n" +
        "This closes the menu, discards unsaved changes and asks the model to edit the original files.", "Send and request edits")) {
        pi.sendUserMessage(removalRequest(report));
        finish();
      }
    };
    return result;
  }
  return {
    panel, settings: footer.panel, estimate, pending, applyPreset, isBundled, bundle, bundleId, agentDir,
    get showingSnapshot() { return showSnapshot && !!snapshot; },
    hideSnapshot() { showSnapshot = false; },
    get loadout() { return loadout; },
    get active() { return active; },
    get presets() { return presets; },
    async refresh(ctx: ExtensionContext) {
      showSnapshot = false;
      await readSettings(ctx);
      await select(ctx);
    },
    async commit(ctx: ExtensionContext, next: Preset[]) {
      await savePreferences(settingsPath, [], undefined, { previous: local(presets).map(stored), next: local(next).map(stored),
        previousBundles: assignments(presets), nextBundles: assignments(next) });
      presets = [...local(next), ...next.filter(isBundled)];
      await select(ctx);
    },
  };
}
