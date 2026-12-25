import { stripVTControlCharacters } from "node:util";
import { FooterComponent, SettingsManager, type CompactionSettings, type ContextUsage, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { allocateImageId, Container, encodeKitty, getCapabilities, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import type { startupDelta } from "./controls.ts";
import { layersPng } from "./layers.ts";
import { pressPng } from "./press.ts";
import { footerDefaults, footerKeys, saveFooter, type FooterSettings } from "./preferences.ts";
import type { Panel } from "./preview.ts";

type PresetStatus = { name: string } & ReturnType<typeof startupDelta>;
const fields: Record<keyof FooterSettings, [string, string]> = {
  icon: ["Icon", "Show the Layers icon for a named preset."],
  preset: ["Preset name", "Show the active named preset."],
  tokenDelta: ["Token change", "Estimated startup tokens added or saved compared with Default."],
  percentDelta: ["Percentage change", "Startup token change as a percentage of Default."],
  tokensUsed: ["Tokens used", "Tokens currently in context, not the total spent in this session."],
  windowSize: ["Context limit", "Auto-compaction threshold, or the full window when no positive threshold applies."],
  percentUsed: ["Percentage used", "Share of the context limit in use."],
  usageBar: ["Usage bar", "Show how much of the context limit is in use."],
  compactions: ["Compactions", "Completed compactions on this branch. Hidden until the first compaction."],
};
const signed = (n: number) => (n < 0 ? "−" : n > 0 ? "+" : "") + Math.abs(n).toLocaleString("en-US");
const wholeK = (n: number) => n < 1000 ? String(n) : Math.round(n / 1000) + "k";
const pair = (a: string, b: string) => a && b ? `${a} (${b})` : a || b;

function contextLimit(window: number, model: ExtensionContext["model"], compaction?: CompactionSettings) {
  try {
    // Let Pi resolve its defaults and the active model's overrides.
    const { enabled, reserveTokens } = SettingsManager.inMemory({ compaction }).getCompactionSettings(model);
    return enabled && reserveTokens < window ? window - reserveTokens : window;
  } catch {
    // Invalid compaction settings must not break the footer.
    return window;
  }
}

function footerIcon(png: string) {
  let image: string | undefined;
  return (ctx: ExtensionContext, glyph: string) => {
    if (getCapabilities().images !== "kitty") return ctx.ui.theme.fg("warning", glyph);
    // Reserve two cells without moving the cursor twice. Pi folds ordinary spaces in statuses.
    image ??= encodeKitty(png, { columns: 2, rows: 1, imageId: allocateImageId(), moveCursor: false });
    // A zero-width word joiner protects both cells from trim() in icon-only mode.
    return image + "\u00a0\u00a0\u2060";
  };
}

export function createFooter(settingsPath: string, getSettings: ExtensionAPI["getSettings"]) {
  let show = footerDefaults;
  let preset: PresetStatus | undefined;
  const layers = footerIcon(layersPng);
  const press = footerIcon(pressPng);
  let compactions = 0;
  function restoreBranch(branch: readonly SessionEntry[]) {
    compactions = branch.filter(entry => entry.type === "compaction").length;
  }
  // Invisible separators distinguish our usage from identical text in neighboring statuses.
  const marker = "\u2063";
  let clickable = false;
  const tracksUsage = () => show.tokensUsed || show.percentUsed || show.usageBar;
  const tracksLimit = () => show.windowSize || show.percentUsed || show.usageBar;
  const live = () => show.windowSize || tracksUsage();

  // Neither idle !commands nor Pi's /settings auto-compact toggle emit a refresh
  // event. Only rebuild the projection when a displayed value could have changed.
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  let renderedLeaf: string | null;
  let renderedUsage: ContextUsage | undefined;
  let renderedAutoCompact: boolean | undefined;
  function stopWatching() {
    clearInterval(timer);
    timer = undefined;
  }
  function watch(ctx: ExtensionContext) {
    stopWatching();
    if (closed || ctx.mode !== "tui" || !live()) return;
    timer = setInterval(() => {
      try {
        if (tracksUsage() && ctx.sessionManager.getLeafId() !== renderedLeaf && ctx.isIdle()) render(ctx);
        else if (tracksLimit()) {
          const { compaction } = getSettings();
          if (compaction?.enabled !== renderedAutoCompact) paint(ctx, compaction);
        }
      } catch {
        // The runner can invalidate every context getter, including ctx.ui.
        stopWatching();
      }
    }, 500);
    timer.unref();
  }

  function values(usage?: ContextUsage, limit?: number) {
    const percent = usage?.tokens == null || !limit ? null : usage.tokens * 100 / limit;
    const filled = percent == null ? 0 : Math.max(0, Math.min(12, Math.round(percent * 12 / 100)));
    return {
      icon: preset ? "󰌨" : "",
      preset: preset?.name ?? "",
      tokenDelta: preset ? signed(preset.difference) + " tok" : "",
      percentDelta: preset?.percent == null ? "" : signed(preset.percent) + "%",
      tokensUsed: usage?.tokens == null ? "" : wholeK(usage.tokens),
      windowSize: limit != null ? wholeK(limit) : "",
      percentUsed: percent == null ? "" : percent.toFixed(1) + "%",
      usageBar: percent == null ? "" : "━".repeat(filled) + "·".repeat(12 - filled),
      compactions: compactions ? String(compactions) : "",
    };
  }

  function render(ctx: ExtensionContext) {
    if (closed || ctx.mode !== "tui") return;
    if (tracksUsage()) renderedLeaf = ctx.sessionManager.getLeafId();
    renderedUsage = live() ? ctx.getContextUsage() : undefined;
    paint(ctx, tracksLimit() ? getSettings().compaction : undefined);
  }

  function paint(ctx: ExtensionContext, compaction?: CompactionSettings) {
    const theme = ctx.ui.theme;
    const context = renderedUsage;
    renderedAutoCompact = compaction?.enabled;
    const limit = context && tracksLimit() ? contextLimit(context.contextWindow, ctx.model, compaction) : undefined;
    const v = values(context, limit);
    // Usage can cross the threshold before Pi compacts. Allow for the whole window.
    const countWidth = context ? Math.max(4, wholeK(context.contextWindow).length) : 4;
    for (const key of footerKeys) if (!show[key]) v[key] = "";
    if (v.icon) v.icon = layers(ctx, v.icon);
    if (v.compactions) v.compactions = press(ctx, "󰡍") + " " + v.compactions;
    const delta = pair(v.tokenDelta, v.percentDelta);
    const color = !preset?.difference ? "muted" : preset.difference < 0 ? "success" : "warning";
    const startup = [v.icon, v.preset, delta && theme.fg(color, delta)].filter(Boolean).join(" ");
    // Pi folds ordinary spaces, so use nonbreaking spaces for numeric padding.
    const used = (v.tokensUsed || "—").padStart(countWidth, "\u00a0");
    const count = v.windowSize && show.tokensUsed ? `${used} / ${v.windowSize}`
      : v.tokensUsed ? used + " tok" : v.windowSize ? v.windowSize + " limit" : "";
    const bar = v.usageBar.replace(/━+|·+/g, part => theme.fg(part[0] === "━" ? "accent" : "dim", part));
    const percent = v.percentUsed && theme.fg("accent", v.percentUsed.padStart(6, "\u00a0"));
    const usage = [bar, pair(count, percent)].filter(Boolean).join(" ");
    const meter = clickable && usage ? marker + usage + marker : usage;
    const status = [startup, meter, v.compactions].filter(Boolean).join(" ");
    // Without a preset or click marker, protect leading padding from Pi's trim().
    ctx.ui.setStatus("pi-context", status.startsWith("\u00a0") ? "\u2060" + status : status || undefined);
  }

  // setStatus only accepts text. Use a zero-row widget to find Pi's mounted footer
  // and receive component-local clicks without replacing it or taking over terminal input.
  function clicks(tui: TUI, open: () => void) {
    const widget = { render: () => [], invalidate() {} };
    // Pi's dock ends with the editor slot, below-editor widgets and the footer.
    const [editor, , bottom] = tui.children.slice(-3);
    if (!(editor instanceof Container) || !(bottom instanceof Container)) return widget;
    const footer: Component | undefined = bottom.children.find(child => child instanceof FooterComponent);
    if (!footer) return widget;

    const previous = footer.handleMouse;
    const handleMouse: NonNullable<Component["handleMouse"]> = event => {
      const result = previous?.call(footer, event);
      if (result) return result;
      if (closed || event.type !== "click" || event.button !== "left") return;
      // Native dialogs (including login) temporarily replace the prompt. Opening a
      // custom component there would discard the dialog rather than resume it.
      const prompt = editor.children[0];
      if (!prompt || !("getText" in prompt) || !("onSubmit" in prompt) || typeof prompt.onSubmit !== "function") return;
      const { x, y, width } = event;
      // A status extension may have wrapped the component since we attached.
      // Measure the mounted row, which can move down when the session ID wraps.
      const mounted = bottom.children.find(child => child instanceof FooterComponent);
      const line = mounted?.render(width)[y];
      if (!line) return;
      if (y === 1) {
        const stats = stripVTControlCharacters(line).split(/ {2,}/)[0];
        const meter = /(?:\d+(?:\.\d+)?%|\?)\/\d+(?:\.\d+)?[kM]?/.exec(stats);
        if (!meter) return;
        const start = visibleWidth(stats.slice(0, meter.index));
        if (x < start || x >= start + meter[0].length) return;
      } else if (y >= 2) {
        const [before, usage, after] = line.split(marker);
        if (!usage) return;
        const start = visibleWidth(before);
        // If Pi truncated the closing marker, exclude the trailing "...".
        const end = start + visibleWidth(usage) - (after === undefined ? 3 : 0);
        if (x < start || x >= end) return;
      } else return;
      open();
      return { handled: true };
    };
    footer.handleMouse = handleMouse;
    clickable = true;
    return {
      ...widget,
      dispose() {
        clickable = false;
        if (footer.handleMouse !== handleMouse) return;
        if (previous) footer.handleMouse = previous;
        else delete footer.handleMouse;
      },
    };
  }

  return {
    clicks,
    restoreBranch,
    compacted(_event: unknown, ctx: ExtensionContext) {
      if (closed || ctx.mode !== "tui") return;
      restoreBranch(ctx.sessionManager.getBranch());
      if (live() || show.compactions) render(ctx);
    },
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
      const usage = ctx.getContextUsage();
      const current = values(usage, usage && contextLimit(usage.contextWindow, ctx.model, getSettings().compaction));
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
