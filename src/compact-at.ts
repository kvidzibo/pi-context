import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { estimateTokens, SettingsManager, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { minCompactAt, validCompactAt, type Preset } from "./preferences.ts";
import type { Item } from "./preview.ts";

type Resolved = ReturnType<SettingsManager["getCompactionSettings"]>;

/** Models whose window is no larger than the limit keep Pi's own settings. */
export function limited(settings: Resolved, window: number | undefined, limit: number | undefined): Resolved {
  if (!limit || !window || limit >= window) return settings;
  // Retaining more than the limit allows would trigger compaction again right away.
  const keepRecentTokens = Math.min(settings.keepRecentTokens, Math.floor(limit / 2));
  return { enabled: true, reserveTokens: window - limit, keepRecentTokens };
}

/**
 * Pi subtracts the reserve from the window of the physical model that answered or is routed to next,
 * which isn't known here. Derive the reserve from the current context instead, so that Pi's check
 * gives the same result as `limited` for any window.
 */
function limitedVirtual(settings: Resolved, limit: number, { tokens, window }: Usage): Resolved {
  // The latest window is the best guess for the next one. Up to the limit, a small window keeps Pi's overflow recovery and retention.
  const small = !!window && window <= limit && tokens <= limit;
  if (small && !settings.enabled) return settings;
  // With Auto-compact off, nothing compacts up to the limit, even if a small window can't fit the request.
  const reserve = settings.enabled ? Math.min(settings.reserveTokens, limit - tokens + 1) : -Number.MAX_SAFE_INTEGER;
  return {
    enabled: true,
    reserveTokens: tokens > limit ? Number.MAX_SAFE_INTEGER : reserve,
    keepRecentTokens: small ? settings.keepRecentTokens : Math.min(settings.keepRecentTokens, Math.floor(limit / 2)),
  };
}

type Usage = { tokens: number; window?: number };
/** The context size Pi compares with its threshold, and the window of the latest physical model or, before a response, the declared one. */
function contextUsage(ctx: Pick<ExtensionContext, "getContextUsage" | "sessionManager">): Usage {
  const usage = ctx.getContextUsage(), window = usage?.contextWindow;
  if (usage?.tokens != null) return { tokens: usage.tokens, window };
  // Unknown right after compaction, and before the first response without a declared window.
  const { messages } = ctx.sessionManager.buildSessionProjection();
  const system = getCurrentSystemMessage(messages);
  const tokens = [...system ? [system] : [], ...messages.filter(message => message.role !== "system")]
    .reduce((sum, message) => sum + estimateTokens(message), 0);
  return { tokens, window };
}

// Extensions only get a copy of the settings. Observe which manager serves the copy.
function settingsManager(pi: ExtensionAPI) {
  const prototype = SettingsManager.prototype;
  const original = prototype.getSettings;
  let manager: SettingsManager | undefined;
  prototype.getSettings = function () {
    manager = this;
    return original.call(this);
  };
  try { pi.getSettings(); } finally { prototype.getSettings = original; }
  return manager;
}

/** The user's choice for this session. Without one, Pi's own setting applies. */
export type AutoCompact = { enabled?: boolean; clear: () => void };
type Session = { limit: () => number | undefined; usage: () => Usage; auto?: AutoCompact };
// Each session loads its own copy of this module, so keep shared state on the manager.
// Change the key with the wrapper, so /reload replaces the one from an earlier version.
const sessionsKey = Symbol.for("pi-context:compact-at-3");
type Shared = SettingsManager & { [sessionsKey]?: Set<Session> };

/**
 * Pi has no extension API for its compaction threshold, or for Auto-compact in one session.
 * Adjust this session's resolved settings, so Pi's own checks, summaries, cancellation and events stay in charge.
 * Pi gives each session its own manager. SDK hosts that share one share its compaction settings:
 * sessions can't be told apart, so Pi's settings apply while several with pi-context are open.
 * Returns undefined if this Pi version or manager doesn't allow it.
 */
export function overrideCompaction(pi: ExtensionAPI, ctx: Parameters<typeof contextUsage>[0], limit: Session["limit"], auto?: AutoCompact) {
  try {
    const manager: Shared | undefined = settingsManager(pi);
    if (typeof manager?.getCompactionSettings !== "function") return;
    let sessions = manager[sessionsKey];
    if (!sessions) {
      const open = sessions = manager[sessionsKey] = new Set<Session>();
      const only = () => open.size === 1 ? [...open][0] : undefined;
      const { getCompactionSettings: original, getCompactionEnabled, setCompactionEnabled } = manager;
      // Pi passes the full model, but types only its key.
      const override = (model?: { provider: string; id: string; api?: string; contextWindow?: number }) => {
        const settings = original.call(manager, model);
        const session = only(), limit = session?.limit();
        if (session && limit && model?.api === "pi-virtual") return limitedVirtual(settings, limit, session.usage());
        return limited(settings, model?.contextWindow, limit);
      };
      try {
        manager.getCompactionSettings = override;
        // Pi resolves the settings above, its footer label and /settings through this getter.
        manager.getCompactionEnabled = () => only()?.auto?.enabled ?? getCompactionEnabled.call(manager);
        // A later change in /settings also applies to this session.
        manager.setCompactionEnabled = enabled => {
          setCompactionEnabled.call(manager, enabled);
          for (const session of open) session.auto?.clear();
        };
      } catch (error) {
        delete manager[sessionsKey];
        throw error;
      }
    }
    // The wrapper stays for later sessions and holds nothing once they close.
    const session: Session = { limit, usage: () => contextUsage(ctx), auto };
    const open = sessions.add(session);
    return { limit: () => open.size === 1 ? limit() : undefined, enabled: () => manager.getCompactionEnabled(), restore: () => { open.delete(session); } };
  } catch {
    // A read-only manager must not stop the rest of the preset from loading.
  }
}

export const compactAtValue = (limit?: number | null) => limit ? limit.toLocaleString("en-US") + " tokens" : "Pi default";

export function compactAtItem(ctx: ExtensionCommandContext, p: Preset): Item {
  const value = compactAtValue(p.compactAt);
  const hint = "Compact once context exceeds this size, even while Pi's Auto-compact is off.";
  return {
    id: "compact-at", section: ["Compaction"], label: "Compact at", value, source: "Pi compaction",
    hint, raw: `Compact at: ${value}\n${hint}\nModels with a smaller context window keep Pi's setting.`, enterLabel: "edit limit",
    enter: async () => {
      const input = (await ctx.ui.input(`Compact at · ${value}\n${hint}\nLeave blank for Pi's setting.`, "e.g. 200k"))?.trim();
      if (input === undefined) return;
      if (!input) { delete p.compactAt; return; }
      const [, digits, k] = /^(\d+|\d{1,3}(?:,\d{3})+)(k?)$/i.exec(input) ?? [];
      const limit = Number(digits?.replaceAll(",", "")) * (k ? 1000 : 1);
      if (!validCompactAt(limit)) throw new Error(`Enter at least ${minCompactAt.toLocaleString("en-US")} tokens, e.g. 200k.`);
      p.compactAt = limit;
    },
  };
}
