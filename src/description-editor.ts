import { DynamicBorder, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Editor, matchesKey, ScrollView, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { safeLines, terminalSafe } from "./capture.ts";
import { descriptionFor, setDescription } from "./descriptions.ts";
import { toTokens } from "./estimate.ts";
import { menuHeader, tokens } from "./layout.ts";
import { validDescription } from "./preferences.ts";
import type { Item, Panel, Tab } from "./preview.ts";

export async function editDescription(ctx: ExtensionCommandContext, item: Item, panel: Panel, tabs: readonly Tab[]) {
  const { preset, tool } = item.description!;
  // Mirror the native editor's line ending and tab normalization for equality and reset.
  const display = (s: string) => safeLines(s.replace(/\r\n?/g, "\n"));
  const original = display(tool.description);
  const description = descriptionFor(tool, preset.descriptions ?? []) ?? tool.description;
  const current = display(description);
  const size = (text: string) => JSON.stringify(text).length;
  // Parameter compaction is independent of editing or restoring the description.
  const fixed = item.chars! - size(description);
  const result = await ctx.ui.custom<{ text: string; save: boolean } | undefined>((tui, theme, keys, done) => {
    const accent = (s: string) => theme.fg("accent", s);
    const muted = (s: string) => theme.fg("muted", s);
    const warn = (s: string) => theme.fg("warning", s);
    const border = new DynamicBorder();
    const editor = new Editor(tui, { borderColor: accent, selectList: {
      selectedPrefix: accent, selectedText: accent, description: muted, scrollInfo: muted, noMatch: warn,
    } });
    editor.setText(current);
    editor.disableSubmit = true;
    const source = new Text(muted(original), 0, 0);
    const scroll = new ScrollView(source, { overscroll: "contain" });
    let reading = false;
    let leaving = false;
    let focused = false;
    return {
      capturesViewportInput: true,
      get focused() { return focused; },
      set focused(on: boolean) { focused = on; editor.focused = on && !reading; },
      invalidate() { border.invalidate(); source.invalidate(); editor.invalidate(); },
      render(width: number) {
        const inner = Math.max(1, width - 4);
        const split = width >= 80;
        const left = split ? Math.floor((inner - 5) / 2) : inner;
        const right = split ? inner - 5 - left : inner;
        const edges = border.render(width);
        const value = editor.getExpandedText();
        const chars = fixed + size(value === original ? tool.description : value);
        const delta = toTokens(chars) - toTokens(item.raw.length);
        const total = panel.startupChars! - item.chars! + chars;
        const status = !validDescription(value) && value !== original ? warn("Enter a description or restore the original.")
          : delta < 0 ? theme.fg("success", `−${-delta} tokens`) : delta > 0 ? warn(`+${delta} tokens`) : muted("Same size");
        const compact = width < 96 || tui.terminal.rows < 22;
        const lines = [menuHeader(theme, tabs, "Startup", width),
          `Editing preset  ${preset.name}` + (panel.unsaved || current !== value ? warn("  ● Unsaved") : ""),
          muted("Startup / ") + theme.bold(terminalSafe(tool.name)) + muted(" / Description")];
        const foot = [
          ...wrapTextWithAnsi(`Tool ≈ ${tokens(item.raw.length)} → ${tokens(chars)}   ${status}   Preset ≈ ${tokens(total)} tokens`, inner),
          theme.fg("dim", "─".repeat(inner)),
          ...wrapTextWithAnsi(leaving ? `${warn("Your rewrite is not applied yet.")}   ${accent("Esc")} discard it   ${accent("Ctrl+Enter/F2")} apply to draft   ${accent("Ctrl+S")} save preset\n${muted("Any other key continues editing.")}`
            : reading ? `${accent("↑↓ PgUp/PgDn")} scroll   ${accent("Tab")} edit   ${accent("Esc")} cancel`
            : compact ? `${accent("F2")} apply   ${accent("Ctrl+S")} save   ${accent("Esc")} cancel\n${accent("Tab")} original   ${accent("F3")} clear   ${accent("F4")} restore`
            : `${accent("Ctrl+Enter/F2")} apply to draft   ${accent("Ctrl+S")} save preset   ${accent("F4")} restore original   ${accent("Esc")} cancel\n${accent("Tab")} original   ${accent("F3")} clear   ${muted("Parameters and grammar unchanged.")}`, inner),
        ];
        const room = Math.max(3, tui.terminal.rows - 4 - edges.length * 2 - lines.length - foot.length - 1);
        const editLines = editor.render(right);
        const raw = source.render(left);
        const height = split ? Math.max(editLines.length, Math.min(room, raw.length)) : reading ? room : editLines.length;
        scroll.updateLayout(raw.length, height, () => tui.requestRender());
        const originalLines = [(reading ? accent : muted)(`ORIGINAL ≈ ${tokens(size(tool.description))}`) +
          (raw.length > height ? muted(`  ${scroll.scrollTop + 1}–${Math.min(scroll.scrollTop + height, raw.length)}/${raw.length}`) : ""),
          ...raw.slice(scroll.scrollTop, scroll.scrollTop + height)];
        const overrideLines = [(reading ? muted : accent)(`OVERRIDE ≈ ${tokens(size(value))}`), ...editLines];
        for (let i = 0; i <= height; i++) {
          const line = truncateToWidth(originalLines[i] ?? "", left);
          lines.push(split ? line + " ".repeat(Math.max(0, left - visibleWidth(line))) + muted("  │  ") + (overrideLines[i] ?? "")
            : (reading ? originalLines : overrideLines)[i] ?? "");
        }
        return [...edges, ...[...lines, ...foot].map(line => "  " + truncateToWidth(line, inner)), ...edges];
      },
      handleInput(data: string) {
        if (keys.matches(data, "tui.select.cancel")) {
          if (leaving || editor.getExpandedText() === current) return done(undefined);
          leaving = true;
          reading = false;
          editor.focused = focused;
          return tui.requestRender();
        }
        leaving = false;
        if (keys.matches(data, "tui.input.tab")) {
          reading = !reading;
          editor.focused = focused && !reading;
        } else if (reading) {
          if (keys.matches(data, "tui.select.up")) scroll.scrollBy(-1);
          if (keys.matches(data, "tui.select.down")) scroll.scrollBy(1);
          if (keys.matches(data, "tui.select.pageUp")) scroll.scrollBy(-scroll.viewportHeight);
          if (keys.matches(data, "tui.select.pageDown")) scroll.scrollBy(scroll.viewportHeight);
        } else if (matchesKey(data, "ctrl+s") || matchesKey(data, "ctrl+enter") || matchesKey(data, "f2")) {
          const text = editor.getExpandedText();
          if (text === original || validDescription(text)) return done({ text, save: matchesKey(data, "ctrl+s") });
        } else if (matchesKey(data, "f4")) editor.setText(original);
        else if (matchesKey(data, "f3")) editor.setText("");
        else editor.handleInput(keys.matches(data, "tui.input.submit") ? "\n" : data);
        tui.requestRender();
      },
    };
  });
  if (!result) return;
  if (result.text !== current || result.text === original) {
    setDescription(preset, tool, result.text === original ? undefined : result.text);
  }
  if (result.save) await panel.save!();
}
