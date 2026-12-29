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

/**
 * Pi has no extension API for its compaction threshold. Adjust this session's resolved
 * settings, so Pi's own checks, summaries, cancellation and events stay in charge.
 * Returns undefined if this Pi version doesn't expose them.
 */
export function overrideCompaction(pi: ExtensionAPI, limit: () => number | undefined) {
  const manager = settingsManager(pi);
  if (typeof manager?.getCompactionSettings !== "function") return;
  const original = manager.getCompactionSettings;
  let disposed = false;
  // Pi passes the full model, but types only its key.
  const override: typeof original = (model?: { provider: string; id: string; contextWindow?: number }) =>
    limited(original.call(manager, model), model?.contextWindow, disposed ? undefined : limit());
  manager.getCompactionSettings = override;
  return () => {
    // A later wrapper on a shared manager may still call this one.
    disposed = true;
    if (manager.getCompactionSettings === override) manager.getCompactionSettings = original;
  };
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
