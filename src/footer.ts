import { stripVTControlCharacters } from "node:util";
import { FooterComponent, SettingsManager, type AgentSession, type CompactionSettings, type ContextUsage, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { allocateImageId, Container, getCapabilities, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { limited } from "./compact-at.ts";
import type { startupDelta } from "./controls.ts";
import { footerIconsPng } from "./footer-icons.ts";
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
  compactions: ["Compactions", "Completed compactions on this branch. The icon is dimmed while auto-compaction is off; click it to switch."],
};
const signed = (n: number) => (n < 0 ? "−" : n > 0 ? "+" : "") + Math.abs(n).toLocaleString("en-US");
const wholeK = (n: number) => n < 1000 ? String(n) : Math.round(n / 1000) + "k";
const pair = (a: string, b: string) => a && b ? `${a} (${b})` : a || b;

function contextLimit(window: number, model: ExtensionContext["model"], compaction?: CompactionSettings, compactAt?: number) {
  try {
    // Let Pi resolve its defaults and the active model's overrides.
    const { enabled, reserveTokens } = limited(
      SettingsManager.inMemory({ compaction }).getCompactionSettings(model), window, compactAt);
    return enabled && reserveTokens < window ? window - reserveTokens : window;
  } catch {
    // Invalid compaction settings must not break the footer.
    return window;
  }
}

// Pi's main screen deletes only the first Kitty image ID on a changed row.
// Place both halves of one sprite under that ID so neither can be left behind.
function kittyIcons() {
  const placement = `q=2,C=1,c=2,r=1,i=${allocateImageId()},w=80,h=76`;
  const upload = (x: number) => `\x1b_Ga=T,f=100,${placement},x=${x};${footerIconsPng}\x1b\\`;
  const again = (x: number) => `\x1b_Ga=p,${placement},x=${x};\x1b\\`;
  // Press is first on the row without Layers, and second after it.
  return { layers: upload(0), on: { first: upload(80), second: again(80) }, off: { first: upload(160), second: again(160) } };
}

// Pi Child and Pi Job find their own statuses by the first U+2062 or U+2064 on the row,
// and would take our clicks if we used those characters.
const pressMarker = "\u2061";
// Prefix the text fallback with an invisible marker so neighboring glyphs are untouched.
const pressGlyph = pressMarker + "󰡍";
// Reserve two cells without advancing twice. The word joiner protects them from trim().
const iconCells = "\u00a0\u00a0\u2060";

export function createFooter(settingsPath: string, getSettings: ExtensionAPI["getSettings"],
  compactAt: () => number | undefined = () => undefined) {
  let show = footerDefaults;
  let preset: PresetStatus | undefined;
  let icons: ReturnType<typeof kittyIcons> | undefined;
  let counter = "";
  let placement = "";
  let textPress = "";
  let textLayers = "";
  let compactions = 0;
  function restoreBranch(branch: readonly SessionEntry[]) {
    compactions = branch.filter(entry => entry.type === "compaction").length;
  }
  // Invisible separators distinguish our usage from identical text in neighboring statuses.
  const marker = "\u2063";
  let clickable = false;
  const tracksUsage = () => show.tokensUsed || show.percentUsed || show.usageBar;
  const tracksLimit = () => show.windowSize || show.percentUsed || show.usageBar;
  const tracksSettings = () => tracksLimit() || show.compactions;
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
    if (closed || ctx.mode !== "tui" || !(live() || show.compactions)) return;
    timer = setInterval(() => {
      try {
        if (tracksUsage() && ctx.sessionManager.getLeafId() !== renderedLeaf && ctx.isIdle()) render(ctx);
        else if (tracksSettings()) {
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

  const limitFor = (ctx: ExtensionContext, window: number) => contextLimit(window, ctx.model, getSettings().compaction, compactAt());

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
      compactions: String(compactions),
    };
  }

  function render(ctx: ExtensionContext) {
    if (closed || ctx.mode !== "tui") return;
    if (tracksUsage()) renderedLeaf = ctx.sessionManager.getLeafId();
    renderedUsage = live() ? ctx.getContextUsage() : undefined;
    paint(ctx, tracksSettings() ? getSettings().compaction : undefined);
  }

  function paint(ctx: ExtensionContext, compaction?: CompactionSettings) {
    const theme = ctx.ui.theme;
    const context = renderedUsage;
    renderedAutoCompact = compaction?.enabled;
    const auto = compaction?.enabled ?? true;
    const limit = context && tracksLimit() ? contextLimit(context.contextWindow, ctx.model, compaction, compactAt()) : undefined;
    const v = values(context, limit);
    // Usage can cross the threshold before Pi compacts. Allow for the whole window.
    const countWidth = context ? Math.max(4, wholeK(context.contextWindow).length) : 4;
    for (const key of footerKeys) if (!show[key]) v[key] = "";
    textLayers = v.icon && theme.fg("warning", v.icon);
    textPress = v.compactions && theme.fg(auto ? "warning" : "dim", pressGlyph);
    const kitty = (v.icon || v.compactions) && getCapabilities().images === "kitty"
      ? icons ??= kittyIcons() : undefined;
    placement = kitty && v.compactions ? kitty[auto ? "on" : "off"][v.icon ? "second" : "first"] : "";
    const press = placement ? placement + iconCells : textPress;
    if (v.icon) v.icon = kitty ? kitty.layers + iconCells : textLayers;
    counter = v.compactions && press + " " + v.compactions;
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
    const toggle = clickable && counter ? pressMarker + counter + pressMarker : counter;
    const status = [startup, meter, toggle].filter(Boolean).join(" ");
    // Without a preset or click marker, protect leading padding from Pi's trim().
    ctx.ui.setStatus("pi-context", status.startsWith("\u00a0") ? "\u2060" + status : status || undefined);
  }

  // Pi truncates the combined row after joining extensions. Remove an incomplete
  // counter, including any retained image command, while keeping Pi's ellipsis.
  function finishRow(line: string, tui: TUI) {
    if (counter) {
      const token = placement || pressGlyph;
      const start = line.indexOf(token);
      if (start >= 0) {
        const tail = line.slice(start + token.length);
        const expected = counter.slice(counter.indexOf(token) + token.length);
        if (!tail.startsWith(expected)) {
          // Pi may drop the glyph's closing color code along with the count.
          line = line.slice(0, start) + tail.replace(/^((?:\x1b\[[\d;]*m)*)[\u00a0\u2060 \d]*/, "$1");
        }
      }
    }
    // Pi cleans up only one image ID per row. Yield it to any other extension,
    // regardless of sort order, using text in our two-cell slots instead.
    if (!icons || !line.includes("\x1b_G")) return line;
    const others = line.replace(icons.layers, "").replace(placement, "");
    // Fullscreen skips highlighting on image rows. Use the same two-cell
    // text fallbacks while selection reaches the bottom status line. Inspect
    // bounds only: hasActiveSelection() copies the entire selected transcript.
    const bounds = Reflect.get(tui, "getSelectionBounds");
    const end = typeof bounds === "function" ? bounds.call(tui)?.end : undefined;
    const selected = end && !end.scrollView && end.row === tui.terminal.rows - 1;
    if (!selected && !others.includes("\x1b_G")) return line;
    line = line.replace(icons.layers + "\u00a0", textLayers);
    return placement ? line.replace(placement + iconCells, textPress + "\u00a0") : line;
  }

  // Extensions can read Pi's settings but not change them. Do what /settings does,
  // through the session held by Pi's footer.
  function toggleAutoCompact(footer: FooterComponent, ctx: ExtensionContext) {
    const session: Partial<AgentSession> | undefined = Reflect.get(footer, "session");
    if (typeof session?.setAutoCompactionEnabled !== "function") return false;
    const enabled = !session.autoCompactionEnabled;
    session.setAutoCompactionEnabled(enabled);
    if (session.autoCompactionEnabled !== enabled) {
      ctx.ui.notify(`Saved for other projects. This project’s settings keep auto-compaction ${enabled ? "off" : "on"}.`, "warning");
    }
    footer.setAutoCompactEnabled(!!session.autoCompactionEnabled);
    paint(ctx, getSettings().compaction);
    return true;
  }

  // setStatus only accepts text. Use a zero-row widget to find Pi's mounted footer
  // and receive component-local clicks without replacing it or taking over terminal input.
  function clicks(tui: TUI, open: () => void, ctx: ExtensionContext) {
    const widget = { render: () => [], invalidate() {} };
    // Pi's dock ends with the editor slot, below-editor widgets and the footer.
    const [editor, , bottom] = tui.children.slice(-3);
    if (!(editor instanceof Container) || !(bottom instanceof Container)) return widget;
    // The slot survives custom footers being installed and removed.
    const previousRender = bottom.render;
    function renderFooter(this: Container, width: number) {
      const lines = previousRender.call(this, width);
      return this.children.some(child => child instanceof FooterComponent) ? lines.map(line => finishRow(line, tui)) : lines;
    }
    bottom.render = renderFooter;
    function restoreRender() {
      if (bottom.render === renderFooter) bottom.render = previousRender;
    }
    const footer: (FooterComponent & Component) | undefined = bottom.children.find(child => child instanceof FooterComponent);
    if (!footer) return { ...widget, dispose: restoreRender };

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
        // Match the whole counter: a preset name or another status may contain the marker.
        const at = counter ? line.indexOf(pressMarker + counter + pressMarker) : -1;
        const press = visibleWidth(line.slice(0, at));
        if (at >= 0 && x >= press && x < press + visibleWidth(counter)) {
          return toggleAutoCompact(footer, ctx) ? { handled: true } : undefined;
        }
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
        restoreRender();
        if (footer.handleMouse !== handleMouse) return;
        if (previous) footer.handleMouse = previous;
        else delete footer.handleMouse;
      },
    };
  }

  return {
    clicks,
    limit: limitFor,
    restoreBranch,
    refreshBranch(_event: unknown, ctx: ExtensionContext) {
      if (closed || ctx.mode !== "tui") return;
      const previous = compactions;
      restoreBranch(ctx.sessionManager.getBranch());
      if (live() || (show.compactions && compactions !== previous)) render(ctx);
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
      const current = values(usage, usage && limitFor(ctx, usage.contextWindow));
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
