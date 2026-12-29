import { SettingsManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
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

type Limit = () => number | undefined;
// Each session loads its own copy of this module, so keep shared state on the manager.
const limitsKey = Symbol.for("pi-context:compact-at");
type Shared = SettingsManager & { [limitsKey]?: Set<Limit> };

/**
 * Pi has no extension API for its compaction threshold. Adjust this session's resolved
 * settings, so Pi's own checks, summaries, cancellation and events stay in charge.
 * Pi gives each session its own manager. SDK hosts that share one share its compaction settings:
 * sessions can't be told apart, so Pi's settings apply while several with pi-context are open.
 * Returns undefined if this Pi version or manager doesn't allow it.
 */
export function overrideCompaction(pi: ExtensionAPI, limit: Limit) {
  try {
    const manager: Shared | undefined = settingsManager(pi);
    if (typeof manager?.getCompactionSettings !== "function") return;
    let limits = manager[limitsKey];
    if (!limits) {
      const open = limits = manager[limitsKey] = new Set<Limit>();
      const original = manager.getCompactionSettings;
      // Pi passes the full model, but types only its key.
      const override = (model?: { provider: string; id: string; contextWindow?: number }) =>
        limited(original.call(manager, model), model?.contextWindow, open.size === 1 ? [...open][0]() : undefined);
      try { manager.getCompactionSettings = override; } catch (error) {
        delete manager[limitsKey];
        throw error;
      }
    }
    // The wrapper stays for later sessions and holds nothing once they close.
    const open = limits.add(limit);
    return { limit: () => open.size === 1 ? limit() : undefined, restore: () => { open.delete(limit); } };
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
