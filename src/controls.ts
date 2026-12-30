import { stringify } from "yaml";
import { type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { terminalSafe } from "./capture.ts";
import { overrideCompaction, type AutoCompact } from "./compact-at.ts";
import { createFooter } from "./footer.ts";
import { branches, filterStartup, flatten, matchKey, startupContent, type StartupMessage } from "./startup.ts";
import type { Preset } from "./preferences.ts";
import { launchEnvironment } from "./verify.ts";
import { fingerprint, registerLauncher } from "./launch.ts";
import { launchPreset, localPresets, readCatalog, saveCatalog, unlessUnused, type Catalog } from "./catalog.ts";
import { hiddenTools, readCodemodeOnly } from "./codemode-only.ts";
import { estimateFor, toTokens } from "./estimate.ts";
import { isPiCodemode, withOutputLimit } from "./codemode.ts";
import { real, currentLoadout } from "./reload.ts";
import { loadToggles } from "./toggle.ts";
import { modelKey, projectedStartup, projectionBase, startupContext, type SessionSources } from "./projection.ts";
import { modelRules, currentProfile, replacementSource } from "./models.ts";
import { reason, type Profile } from "./profile.ts";
import { renderBreakdown, startupCosts, type Breakdown } from "./breakdown.ts";
import { contextSources } from "./sources.ts";
import { startupPanel } from "./tree.ts";
import { applyDescriptions, declarationOverride } from "./descriptions.ts";
import { confirmAction, type Panel } from "./preview.ts";
import { analyse, removalRequest } from "./provenance.ts";
import { contextHistory, type Source } from "./history.ts";

// Round each projection before comparing, just as the Presets rows do.
export function startupDelta(chars: number, defaultChars: number) {
  const baseline = toTokens(defaultChars);
  const difference = toTokens(chars) - baseline;
  return { difference, percent: baseline ? Math.round(100 * difference / baseline) : undefined };
}

// pi-review chooses its prompt with this flag. Other worker fields vary per run.
function reviewVariant(worker: string | undefined) {
  if (!worker) return;
  try {
    const files = JSON.parse(worker)?.files;
    if (typeof files === "boolean") return files ? "review:files" : "review:code";
  } catch { /* Unrecognized worker metadata: use the ordinary history. */ }
}

const STATE = "context-controls";
const SNAPSHOT = "context-startup";
const BREAKDOWN = "pi-context:breakdown";
const FOOTER = "pi-context-footer";
const AUTO_COMPACT = "pi-context:auto-compact";
export function startupControls(pi: ExtensionAPI, settingsPath: string, agentDir: string) {
  // Like the codemode extension, keep the list this session loaded with.
  const codemodeOnly = readCodemodeOnly(settingsPath);
  let compaction: ReturnType<typeof overrideCompaction>;
  const auto: AutoCompact = { clear() {
    if (auto.enabled === undefined) return;
    auto.enabled = undefined;
    pi.appendEntry(AUTO_COMPACT, {});
  } };
  const footer = createFooter(settingsPath, () => {
    const settings = pi.getSettings();
    return compaction ? { ...settings, compaction: { ...settings.compaction, enabled: compaction.enabled() } } : settings;
  }, () => compaction?.limit(), enabled => {
    const previous = auto.enabled;
    auto.enabled = enabled;
    if (compaction?.enabled() !== enabled) {
      auto.enabled = previous;
      return false;
    }
    pi.appendEntry(AUTO_COMPACT, { enabled });
    return true;
  });
  pi.on("turn_end", footer.refreshUsage);
  // Boundary hooks can persist compaction drafts without emitting session_compact.
  pi.on("agent_settled", footer.refreshBranch);
  pi.on("session_compact", footer.refreshBranch);
  let recountVersion = 0;
  pi.on("session_shutdown", (_event, ctx) => {
    recountVersion++;
    footer.shutdown();
    compaction?.restore();
    compaction = undefined;
    if (ctx.mode === "tui") ctx.ui.setWidget(FOOTER, undefined);
  });
  let showSnapshot = false;
  let catalog: Catalog = { presets: [], bundles: new Map() };
  let active: Preset | undefined;
  let base: string | undefined;
  const modelSection = /<model>\n[\s\S]*?\n<\/model>/;
  let loadout = currentLoadout();
  modelRules(pi, agentDir, () => active, event => { base = projectionBase(pi, event); });
  let expanded = new Set<string>();
  let snapshot: StartupMessage[] | undefined;
  const recordHistory = contextHistory(agentDir);
  const variant = reviewVariant(process.env.PI_REVIEW_WORKER);
  let historyFailed = false;
  let forcedOriginal: string | undefined;
  let historySource: Source | undefined;
  const persist = () => pi.appendEntry(STATE, { expanded: [...expanded] });
  // Without a user interface, notifications go nowhere.
  const notify = (ctx: ExtensionContext, text: string, type: "error" | "warning") =>
    ctx.hasUI || ctx.mode === "tui" ? ctx.ui.notify(text, type) : console.error(text);
  // Pi adds its own "Error: " prefix.
  const warn = (ctx: ExtensionContext, error: unknown) => notify(ctx, terminalSafe(reason(error)), "error");

  const notified = new Set<string>();
  async function readSettings(ctx: ExtensionContext) {
    const next = await readCatalog(settingsPath, agentDir, message => warn(ctx, message), (name, pending) => {
      const key = JSON.stringify([name, pending]);
      if (notified.has(key)) return;
      notified.add(key);
      notify(ctx, `${name}: ${pending.length} instruction update${pending.length === 1 ? "" : "s"} held back. Open Presets → a → Review updates.`, "warning");
    });
    catalog = next;
    footer.configure(next.footer);
  }
  registerLauncher(pi, agentDir, async request => localPresets(await readCatalog(settingsPath, agentDir,
    unlessUnused(request?.preset, request?.model))), () => active);
  pi.events.on("pi-context:codemode-v1", data => (data as { reply: (preset?: Preset) => void }).reply(active));
  const { PI_CONTEXT_FINGERPRINT, PI_CONTEXT_PRESET } = launchEnvironment();
  // A Pi started by a worker's shell inherits only the fingerprint.
  const launched = PI_CONTEXT_PRESET && PI_CONTEXT_FINGERPRINT;
  const name = launched && PI_CONTEXT_PRESET;
  async function restore(ctx: ExtensionContext, startup = false) {
    catalog = { presets: [], bundles: new Map() };
    footer.configure();
    base = undefined;
    expanded = new Set();
    snapshot = undefined;
    forcedOriginal = undefined;
    historySource = undefined;
    try { await readSettings(ctx); }
    catch (error) { warn(ctx, error); }
    const branch = ctx.sessionManager.getBranch();
    footer.restoreBranch(branch);
    for (const entry of branch) {
      if (entry.type !== "custom") continue;
      if (entry.customType === STATE) {
        // Older entries also stored session exclusions. Only named presets filter startup.
        const data = entry.data as { expanded?: unknown } | undefined;
        if (Array.isArray(data?.expanded) && data.expanded.every((value) => typeof value === "string")) expanded = new Set(data.expanded);
      }
      if (entry.customType === SNAPSHOT && Array.isArray(entry.data)) snapshot = structuredClone(startupContent(entry.data));
    }
    // Snapshot at startup, not when the menu opens: saving global filters
    // doesn't unload anything from a running session. Explicit -e can still
    // expose a globally disabled extension's commands or tools.
    if (startup && catalog.presets.some(p => p.disabledExtensions.length)) {
      try {
        const { resources } = await loadToggles(ctx.cwd, agentDir);
        const off = new Set(resources.filter(r => !r.enabled).map(r => real(r.path)));
        for (const item of [...pi.getCommands(), ...pi.getAllTools()]) off.delete(real(item.sourceInfo.path));
        loadout.unavailable = [...new Set([...loadout.unavailable, ...off])];
      } catch (error) { warn(ctx, error); }
    }
    await select(ctx);
  }
  // Extensions a reload would turn off or on in this session. Both lists are
  // empty when switching between an allowlist and a denylist.
  function reloadChanges(): { off: string[]; on: string[] } | undefined {
    const allowed = active?.allowedExtensions;
    if (allowed || loadout.allowed) {
      const applied = loadout.allowed;
      if (!allowed || !applied) return { off: [], on: [] };
      const off = applied.filter(path => !allowed.includes(path));
      const on = allowed.filter(path => !applied.includes(path));
      return off.length || on.length ? { off, on } : undefined;
    }
    const next = active?.disabledExtensions ?? [];
    const off = next.filter(path => !loadout.disabled.includes(path) && !loadout.unavailable.includes(path));
    const on = loadout.disabled.filter(path => !next.includes(path));
    return off.length || on.length ? { off, on } : undefined;
  }
  const pending = () => !!reloadChanges();
  async function select(ctx: ExtensionContext) {
    // A process shows one terminal UI, but can run other sessions beside it.
    if (ctx.mode === "tui") estimateFor(modelKey(ctx.model));
    const locals = localPresets(catalog);
    active = undefined;
    try {
      active = launchPreset(locals, name || "Default", modelKey(ctx.model));
    } catch (error) {
      // Never retain a stale fingerprint or fall back to the model for a deleted name.
      warn(ctx, error);
    }
    if (active?.compactAt && !compaction) warn(ctx, `${active.name}: this Pi version doesn’t support Compact at. Pi’s own compaction setting applies.`);
    if (launched && active && launched === fingerprint(active)) {
      loadout = { allowed: active.allowedExtensions, disabled: active.disabledExtensions, unavailable: [], omitted: [] };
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
    compaction?.restore();
    // The latest choice applies to the whole session, whichever branch is open.
    const choice = ctx.sessionManager.getEntries().findLast(entry => entry.type === "custom" && entry.customType === AUTO_COMPACT);
    const enabled = choice?.type === "custom" ? (choice.data as { enabled?: unknown } | undefined)?.enabled : undefined;
    auto.enabled = typeof enabled === "boolean" ? enabled : undefined;
    compaction = overrideCompaction(pi, ctx, () => active?.compactAt, auto);
    if (ctx.mode === "tui") {
      ctx.ui.setWidget(FOOTER, tui => footer.clicks(tui, () => {
        // Only dispatch a registered command: never submit a prompt on a missing or ambiguous name.
        if (pi.getCommands().some(c => c.source === "extension" && c.name === "pi-context")) {
          pi.sendUserMessage("/pi-context live", { expandPromptTemplates: true });
        }
      }, ctx), { placement: "belowEditor" });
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
  // Wait for late session_start tool registrations.
  pi.on("resources_discover", async (_event, ctx) => {
    if (!showStartup) return;
    showStartup = false;
    // Pi rebuilds its prompt with discovered skills *after* all discovery
    // handlers finish, before rendering the initial transcript. Load files
    // now, then take one synchronous projection at that point. Only an empty
    // marker is persisted; replay never recalculates old tables.
    const profile = await currentProfile(ctx, agentDir, active, base);
    pi.appendEntry(BREAKDOWN);
    table = { id: ctx.sessionManager.getLeafId(), data: () => {
      const { extensions, prompt, ratio } = costs(ctx, profile, active);
      return { preset: active?.name ?? "Default", extensions, prompt, ratio, pending: pending() };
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
    if (!pi.getAllTools().some(isPiCodemode)) return;
    event.input.code = withOutputLimit(event.input.code, limit);
  });
  pi.on("before_agent_start", (event, ctx) => {
    // Pi reapplies forced prompts after context_with_system, so filter the override too.
    forcedOriginal = event.systemPromptOptions.forceSystemPrompt;
    if (forcedOriginal !== undefined && active?.disabled.length) {
      event.systemPromptOptions.forceSystemPrompt = filterStartup([{ role: "system", content: forcedOriginal }], active.disabled)[0].content;
    }
    const { contextFiles, forceSystemPrompt } = event.systemPromptOptions;
    historySource = { files: contextFiles ?? [], forced: forceSystemPrompt, filter: applyPreset,
      hidden: hiddenTools(pi, ctx.model, codemodeOnly) };
  });
  function applyPreset<T extends StartupMessage>(input: T[]) {
    const filtered = filterStartup(input, active?.disabled ?? [], snapshot);
    return active ? applyDescriptions(filtered, pi.getAllTools(), active) : filtered;
  }
  pi.on("context_with_system", async (event, ctx) => {
    const firstCapture = !snapshot;
    if (firstCapture) {
      snapshot = structuredClone(startupContent(event.messages));
      const system = snapshot.find(message => message.role === "system");
      if (forcedOriginal !== undefined && system) {
        system.content = forcedOriginal;
        delete system.sections;
      }
      pi.appendEntry(SNAPSHOT, snapshot);
    }
    // A later model selection or a failed footer projection must not change this request.
    const messages = applyPreset(event.messages);
    // Read the context now: it can be stale once the write finishes.
    const origin = { model: modelKey(ctx.model), preset: active?.name ?? "Default", mode: ctx.mode,
      variant: ctx.mode === "print" ? variant : undefined, session: ctx.sessionManager.getSessionId(), cwd: ctx.cwd };
    // Without the loaded file list, project instructions can't be told apart.
    const recorded = historySource && recordHistory(event.messages, origin, historySource).catch(error => {
      if (historyFailed) return;
      historyFailed = true;
      warn(ctx, "Could not log context changes: " + error);
    });
    if (firstCapture) await recount(ctx).catch(error => warn(ctx, error));
    await recorded;
    return { messages };
  });
  pi.registerEntryRenderer<{ report: string }>("context-analysis", (entry, _options, theme) =>
    new Text(theme.fg("dim", (entry.data?.report ?? "").split("\n").map(terminalSafe).join("\n")), 1, 0));

  const sources = () => ({ base, forced: forcedOriginal !== undefined, snapshot, omitted: loadout.omitted, codemodeOnly });
  // The menu shows a preset with launch tools as its launches see it. The footer, table and exports describe this session.
  const launchSources = (preset?: Preset) => ({ ...sources(), launchTools: preset?.launchTools });
  // All alternatives use the same live project and prompt.
  // Never compare an old session snapshot against a new preset projection.
  function projection(ctx: ExtensionContext, profile: Profile, preset?: Preset, from: SessionSources = sources()) {
    const { messages, tools, preview } = projectedStartup(pi, ctx, agentDir, profile, preset, from);
    const roots = branches(messages, declarationOverride(tools, preset), preview);
    return { profile, roots, tools };
  }
  function costs(ctx: ExtensionContext, profile: Profile, preset?: Preset, from?: SessionSources) {
    const { roots, tools } = projection(ctx, profile, preset, from);
    return startupCosts(roots, tools, preset?.disabled ?? [], agentDir, profile.replacement?.path, contextSources(pi.events),
      profile.active.flatMap(entry => entry.rules));
  }
  async function estimate(ctx: ExtensionContext, preset?: Preset) {
    const profile = await currentProfile(ctx, agentDir, preset, base);
    return { ...costs(ctx, profile, preset, launchSources(preset)), error: profile.rulesError || profile.agentsError };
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
      : projection(ctx, await currentProfile(ctx, agentDir, preset, base), preset, launchSources(preset));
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
    }, !!captured, replacement, preset, contextSources(pi.events),
    new Set(catalog.presets.filter(p => catalog.bundles.has(p.name)).flatMap(p => p.disabled.map(matchKey))));
    if (!preset) {
      result.note = captured ? "Session snapshot, not the Default baseline."
        : "Read-only baseline. Save a named copy to customize it.";
      result.actionsLabel = captured ? "Default" : "snapshot";
      if (snapshot) result.actions = () => { showSnapshot = !showSnapshot; };
      return result;
    }
    result.delta = startupDelta(result.startupChars!, (await estimate(ctx)).chars).difference;
    result.actionsLabel = "exclusions";
    const disabled = preset.disabled;
    result.actions = async () => {
      const actions = ["Analyse disabled lines  ·  add a local report to this session", "Ask model to edit source files…"];
      const action = await ctx.ui.select(`${preset.name}  /  Exclusions · ${disabled.length} disabled`, actions);
      if (!action) return;
      if (!disabled.length) { ctx.ui.notify("No disabled branches.", "info"); return; }
      const known = new Set(flatten(roots).map((node) => matchKey(node.exclusion)));
      // The panel may show a remembered replacement rather than the live core tool.
      const registered = new Map([...pi.getAllTools(), ...tools].map(tool => [tool.name, tool]));
      const report = (await analyse(disabled, ctx.getSystemPromptOptions(), [...registered.values()], replacement)).map((item, index) => ({
        ...item, startupMatch: known.has(matchKey(disabled[index])) ? "exact" : "unmatched — source changed or unavailable",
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
    codemodeOnly, panel, settings: footer.panel, contextLimit: footer.limit, estimate, pending, reloadChanges, applyPreset, agentDir,
    startupContext: (ctx: ExtensionCommandContext, preset?: Preset) => startupContext(pi, ctx, agentDir, preset, sources()),
    get showingSnapshot() { return showSnapshot && !!snapshot; },
    hideSnapshot() { showSnapshot = false; },
    get loadout() { return loadout; },
    get active() { return active; },
    get catalog() { return catalog; },
    async refresh(ctx: ExtensionContext) {
      showSnapshot = false;
      await readSettings(ctx);
      await select(ctx);
    },
    async commit(ctx: ExtensionContext, next: Preset[], previous: Catalog) {
      const presets = await saveCatalog(settingsPath, previous, next);
      const saved = { presets, bundles: previous.bundles };
      catalog = saved;
      await select(ctx);
      return saved;
    },
  };
}
