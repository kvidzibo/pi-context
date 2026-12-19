import { stringify } from "yaml";
import { type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { terminalSafe } from "./capture.ts";
import { branches, filterStartup, flatten, exclusionKey, type Branch, type StartupMessage } from "./startup.ts";
import { isExclusion, loadPreferences, savePreferences, type Exclusion } from "./preferences.ts";
import { currentProfile, provisionalPrompt, replacementSource } from "./models.ts";
import { startupPanel } from "./tree.ts";
import type { Panel } from "./preview.ts";
import { analyse, removalRequest } from "./provenance.ts";

const STATE = "context-controls";
const SNAPSHOT = "context-startup";
export function startupControls(pi: ExtensionAPI, settingsPath: string, agentDir: string) {
  let disabled: Exclusion[] = [];
  let expanded = new Set<string>();
  let snapshot: StartupMessage[] | undefined;
  let forcedOriginal: string | undefined;
  const persist = () => pi.appendEntry(STATE, { disabled: structuredClone(disabled), expanded: [...expanded] });
  const warn = (ctx: ExtensionContext, error: unknown) => ctx.ui.notify(terminalSafe(String(error)), "error");

  async function restore(ctx: ExtensionContext) {
    disabled = [];
    expanded = new Set();
    snapshot = undefined;
    forcedOriginal = undefined;
    try { disabled = (await loadPreferences(settingsPath)).disabled; }
    catch (error) { warn(ctx, error); }
    let restored = false;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom") continue;
      if (entry.customType === STATE) {
        const data = entry.data as { disabled?: unknown; expanded?: unknown } | undefined;
        if (Array.isArray(data?.disabled) && data.disabled.every(isExclusion)) {
          disabled = structuredClone(data.disabled);
          restored = true;
        }
        if (Array.isArray(data?.expanded) && data.expanded.every((value) => typeof value === "string")) expanded = new Set(data.expanded);
      }
      if (entry.customType === SNAPSHOT && Array.isArray(entry.data)) snapshot = structuredClone(entry.data);
    }
    if (!restored) persist();
    await recount(ctx);
  }
  pi.on("session_start", async (_event, ctx) => restore(ctx));
  pi.on("session_tree", async (_event, ctx) => restore(ctx));
  pi.on("model_select", async (_event, ctx) => { if (!snapshot) await recount(ctx); });
  pi.on("before_agent_start", (event) => {
    // Pi reapplies forced prompts after context_with_system, so filter the override too.
    forcedOriginal = event.systemPromptOptions.forceSystemPrompt;
    if (forcedOriginal !== undefined) {
      event.systemPromptOptions.forceSystemPrompt = filterStartup([{ role: "system", content: forcedOriginal }], disabled)[0].content;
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
    return { messages: filterStartup(event.messages, disabled, snapshot) };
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
  async function recount(ctx: ExtensionContext) {
    if (!snapshot && disabled.length && ctx.mode === "tui") {
      const provisional = provisionalPrompt(ctx, agentDir, await currentProfile(ctx, agentDir));
      updateStatus(ctx, branches(initial(ctx, provisional)));
    } else updateStatus(ctx);
  }
  function updateStatus(ctx: ExtensionContext, roots?: Branch[]) {
    if (ctx.mode !== "tui") return;
    const off = new Set(disabled.map(exclusionKey));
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

  return async function panel(ctx: ExtensionCommandContext, finish: () => void): Promise<Panel> {
    const profile = await currentProfile(ctx, agentDir);
    const provisional = snapshot ? undefined : provisionalPrompt(ctx, agentDir, profile);
    const roots = branches(initial(ctx, provisional));
    const replacement = replacementSource(agentDir, profile, roots);
    updateStatus(ctx, roots);
    // Start with Pi's structured sections visible, but remember an explicit fold.
    if (!expanded.has("initial-layout")) {
      expanded.add("initial-layout");
      for (const root of roots) {
        if (root.source === "prompt" && root.children.some(child => child.source === "section:tools")) expanded.add(root.id);
      }
    }
    const result = startupPanel(roots, pi.getAllTools(), disabled, expanded, (changed) => {
      persist();
      if (changed) updateStatus(ctx, roots);
    }, !!snapshot, replacement);
    result.actions = async () => {
      const actions = ["Disable permanently", "Analyse disabled lines", "Ask model to remove"];
      const action = await ctx.ui.select(`Exclusions · ${disabled.length} disabled`, actions);
      if (!action) return;
      if (!disabled.length) { ctx.ui.notify("No disabled branches.", "info"); return; }
      if (action === actions[0]) {
        if (await ctx.ui.confirm("Disable permanently?", `Save ${disabled.length} exact exclusions to ${settingsPath}? New sessions will reuse them. Source files are not edited.`)) {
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
  };
}
