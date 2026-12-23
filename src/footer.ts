import type { ContextUsage, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { allocateImageId, encodeKitty, getCapabilities } from "@earendil-works/pi-tui";
import type { startupDelta } from "./controls.ts";
import { layersPng } from "./layers.ts";
import { footerDefaults, footerKeys, saveFooter, type FooterSettings } from "./preferences.ts";
import type { Panel } from "./preview.ts";

type PresetStatus = { name: string } & ReturnType<typeof startupDelta>;
const fields: Record<keyof FooterSettings, [string, string]> = {
  icon: ["Icon", "Show the Layers icon for a named preset."],
  preset: ["Preset name", "Show the active named preset."],
  tokenDelta: ["Token change", "Estimated startup tokens added or saved compared with Default."],
  percentDelta: ["Percentage change", "Startup token change as a percentage of Default."],
  tokensUsed: ["Tokens used", "Tokens currently in context, not the total spent in this session."],
  windowSize: ["Window size", "Maximum context size for the current model."],
  percentUsed: ["Percentage used", "Share of the current model’s context window in use."],
  usageBar: ["Usage bar", "Show how much of the context window is in use."],
};
const signed = (n: number) => (n < 0 ? "−" : n > 0 ? "+" : "") + Math.abs(n).toLocaleString("en-US");
const compact = (n: number) => n < 1000 ? String(n) : Math.round(n / 100) / 10 + "k";
const pair = (a: string, b: string) => a && b ? `${a} (${b})` : a || b;

function values(preset?: PresetStatus, usage?: ContextUsage) {
  const percent = usage?.percent;
  const filled = percent == null ? 0 : Math.max(0, Math.min(12, Math.round(percent * 12 / 100)));
  return {
    icon: preset ? "󰌨" : "",
    preset: preset?.name ?? "",
    tokenDelta: preset ? signed(preset.difference) + " tok" : "",
    percentDelta: preset?.percent == null ? "" : signed(preset.percent) + "%",
    tokensUsed: usage?.tokens == null ? "" : compact(usage.tokens),
    windowSize: usage ? compact(usage.contextWindow) : "",
    percentUsed: percent == null ? "" : percent.toFixed(1) + "%",
    usageBar: percent == null ? "" : "━".repeat(filled) + "·".repeat(12 - filled),
  };
}

export function createFooter(settingsPath: string) {
  let show = footerDefaults;
  let preset: PresetStatus | undefined;
  let layersImage: string | undefined;
  const tracksUsage = () => show.tokensUsed || show.percentUsed || show.usageBar;
  const live = () => show.windowSize || tracksUsage();

  // Idle !commands append directly to the session without a completion event.
  // Check only the leaf ID; never rebuild the projection on an unchanged session.
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  let renderedLeaf: string | null;
  function stopWatching() {
    clearInterval(timer);
    timer = undefined;
  }
  function watch(ctx: ExtensionContext) {
    stopWatching();
    if (closed || ctx.mode !== "tui" || !tracksUsage()) return;
    timer = setInterval(() => {
      try {
        if (ctx.sessionManager.getLeafId() !== renderedLeaf && ctx.isIdle()) render(ctx);
      } catch {
        // The runner can invalidate every context getter, including ctx.ui.
        stopWatching();
      }
    }, 500);
    timer.unref();
  }

  function render(ctx: ExtensionContext) {
    if (closed || ctx.mode !== "tui") return;
    if (tracksUsage()) renderedLeaf = ctx.sessionManager.getLeafId();
    const theme = ctx.ui.theme;
    const v = values(preset, live() ? ctx.getContextUsage() : undefined);
    for (const key of footerKeys) if (!show[key]) v[key] = "";
    if (v.icon && getCapabilities().images === "kitty") {
      // Reserve two cells without moving the cursor twice. Pi folds ordinary spaces in statuses.
      layersImage ??= encodeKitty(layersPng, { columns: 2, rows: 1, imageId: allocateImageId(), moveCursor: false });
      // A zero-width word joiner protects both cells from trim() in icon-only mode.
      v.icon = layersImage + "\u00a0\u00a0\u2060";
    } else if (v.icon) v.icon = theme.fg("warning", v.icon);
    const delta = pair(v.tokenDelta, v.percentDelta);
    const color = !preset?.difference ? "muted" : preset.difference < 0 ? "success" : "warning";
    const startup = [v.icon, v.preset, delta && theme.fg(color, delta)].filter(Boolean).join(" ");
    const count = v.windowSize && show.tokensUsed ? `${v.tokensUsed || "—"} / ${v.windowSize}`
      : v.tokensUsed ? v.tokensUsed + " tok" : v.windowSize ? v.windowSize + " max" : "";
    const bar = v.usageBar.replace(/━+|·+/g, part => theme.fg(part[0] === "━" ? "accent" : "dim", part));
    const usage = [bar, pair(count, v.percentUsed && theme.fg("accent", v.percentUsed))].filter(Boolean).join(" ");
    ctx.ui.setStatus("pi-context", [startup, usage].filter(Boolean).join(" · ") || undefined);
  }

  return {
    start() { closed = false; },
    shutdown() {
      closed = true;
      stopWatching();
    },
    configure(settings?: Partial<FooterSettings>) {
      stopWatching();
      show = { ...footerDefaults, ...settings };
    },
    update(ctx: ExtensionContext, status?: PresetStatus) {
      preset = status;
      render(ctx);
      watch(ctx);
    },
    refreshUsage(_event: unknown, ctx: ExtensionContext) {
      if (live()) render(ctx);
    },
    panel(ctx: ExtensionContext): Panel {
      const current = values(preset, ctx.getContextUsage());
      async function save(patch: Partial<FooterSettings> | null) {
        show = await saveFooter(settingsPath, patch);
        render(ctx);
        watch(ctx);
      }
      return {
        title: "Bottom bar", summary: "All sessions", reset: () => save(null),
        items: footerKeys.map(key => {
          const [label, hint] = fields[key];
          const toggle = () => save({ [key]: !show[key] });
          return { id: key, label, hint, sample: current[key] || "—", value: show[key] ? "on" : "off",
            source: "Bottom bar", raw: hint, enter: toggle, space: toggle,
            section: key === "icon" ? ["Preset"] : key === "tokensUsed" ? ["Live context"] : undefined };
        }),
      };
    },
  };
}
