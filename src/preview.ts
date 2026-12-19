import { DynamicBorder, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { ScrollView, Text, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { normalizedText } from "./startup.ts";
import { terminalSafe } from "./capture.ts";

export const tabs = ["Presets", "Startup", "Instructions", "Extensions", "Capture"] as const;
export type Tab = typeof tabs[number];
export interface Navigation {
  tab: Tab;
  split: boolean;
  selected: Partial<Record<Tab, string>>;
}
export type Action = () => void | Promise<void>;
export interface Item {
  id: string;
  label: string;
  value?: string;
  source: string;
  raw: string;
  chars?: number;
  state?: "on" | "off" | "mixed";
  inherited?: boolean;
  children?: Item[];
  enter?: Action;
  space?: Action;
  spaceLabel?: string;
}
export interface Panel {
  title: string;
  summary: string;
  items: Item[];
  note?: string;
  expanded?: Set<string>;
  onExpand?: () => void;
  actions?: (id?: string) => void | Promise<void>;
  save?: Action;
  back?: Action;
}
export const tokens = (chars: number) => Math.ceil(chars / 4).toLocaleString("en-US");
const safeLines = (s: string) => s.split("\n").map(terminalSafe).join("\n");
const fit = (s: string, n: number) => truncateToWidth(s, Math.max(1, n));
const pair = (left: string, right: string, width: number) => {
  const end = fit(right, Math.floor(width / 2));
  const start = fit(left, width - visibleWidth(end) - 1);
  return start + " ".repeat(Math.max(1, width - visibleWidth(start) - visibleWidth(end))) + end;
};
type Row = { item: Item; depth: number; parent?: Row };

// Actions that open dialogs or touch disk run only after the custom screen closes.
export async function preview(ctx: ExtensionCommandContext, nav: Navigation, panel: Panel): Promise<Action | undefined> {
  return ctx.ui.custom<Action | undefined>((tui, theme, keys, done) => {
    const border = new DynamicBorder();
    const text = new Text("", 1, 0);
    const scroll = new ScrollView(text, { overscroll: "contain" });
    const expanded = panel.expanded ?? new Set<string>();
    const accent = (s: string) => theme.fg("accent", s);
    const muted = (s: string) => theme.fg("muted", s);
    const startup = nav.tab === "Startup";
    // Extensions have a textual on/off summary; only their tool children
    // carry numeric costs. Include collapsed rows so expanding keeps the scale.
    const scale = (items: Item[]): number => items.reduce((max, item) =>
      Math.max(max, item.chars ?? 0, item.children ? scale(item.children) : 0), 1);
    const max = scale(panel.items);
    let rows: Row[] = [];
    let index = 0;
    let detail = false;
    let normalized = false;
    let height = 1;
    const select = (at: number) => {
      index = Math.max(0, Math.min(rows.length - 1, at));
      nav.selected[nav.tab] = rows[index]?.item.id;
    };
    const rebuild = () => {
      rows = [];
      function visit(items: Item[], depth = 0, parent?: Row) {
        for (const item of items) {
          const row = { item, depth, parent };
          rows.push(row);
          if (item.children && expanded.has(item.id)) visit(item.children, depth + 1, row);
        }
      }
      visit(panel.items);
      select(rows.findIndex(row => row.item.id === nav.selected[nav.tab]));
    };
    rebuild();
    function fold(item: Item) {
      if (expanded.has(item.id)) expanded.delete(item.id); else expanded.add(item.id);
      panel.onExpand?.();
      rebuild();
    }
    function read(item: Item, yaml = false) {
      detail = true;
      normalized = yaml;
      text.setText(safeLines(yaml ? normalizedText(item.raw) : item.raw));
      scroll.scrollToStart();
    }
    function reader(width: number, row: Row) {
      const path = [row.item.label];
      for (let parent = row.parent; parent; parent = parent.parent) path.unshift(parent.item.label);
      const header = [
        ...border.render(width),
        accent(" " + terminalSafe(path.join(" › "))),
        muted(" Source: " + terminalSafe(row.item.source)),
        ...(startup ? [accent(normalized ? " Original text  ·  [Normalized YAML]" : " [Original text]  ·  Normalized YAML")] : []),
      ];
      const lines = scroll.render(width);
      const viewport = Math.max(1, tui.terminal.rows - header.length - 8);
      scroll.updateLayout(lines.length, viewport, () => tui.requestRender());
      const start = scroll.scrollTop;
      return [...header, ...lines.slice(start, start + viewport),
        muted(` ${start + 1}–${Math.min(start + viewport, lines.length)}/${lines.length} · Read-only${startup ? "; exclusions not applied" : ""}`),
        muted(" ↑↓ scroll · PgUp/PgDn page · " + (startup ? "Tab view · " : "") + "Esc back"), ...border.render(width)];
    }
    function renderRow({ item, depth }: Row, active: boolean, width: number, bars: boolean) {
      const arrow = item.children?.length ? expanded.has(item.id) ? "▾ " : "▸ " : "  ";
      const state = item.state && item.state !== "on" ? theme.fg("warning", `[${item.state}] `) : "";
      const label = "  ".repeat(Math.min(depth, 6)) + arrow + state + terminalSafe(item.label);
      let value = terminalSafe(item.value ?? "");
      if (item.chars !== undefined) {
        const n = item.chars ? Math.max(1, Math.round(16 * item.chars / max)) : 0;
        const bar = bars ? theme.fg(depth ? "muted" : "accent", "━".repeat(n)) + theme.fg("dim", "·".repeat(16 - n)) : "";
        value = bar + tokens(item.chars).padStart(bars ? 9 : 1) + (value ? "  " + value : "");
      }
      const line = pair(label, value, width - 4);
      return active ? theme.bg("selectedBg", accent(" › " + line + " ")) : "   " + line;
    }
    const activate = (action: Action) => {
      if ((startup || panel.save || nav.tab === "Presets") && !ctx.isIdle()) {
        ctx.ui.notify("Wait for the current response before changing context.", "warning");
        return;
      }
      done(action);
    };
    const changeTab = (step: number) => done(() => {
      nav.tab = tabs[(tabs.indexOf(nav.tab) + step + tabs.length) % tabs.length];
    });

    return {
      capturesViewportInput: true,
      render(width: number) {
        const row = rows[index];
        if (detail && row) return reader(width, row).map(line => fit(line, width));
        const current = row?.item;
        const split = nav.split && width >= 80;
        const inner = Math.max(1, width - 4);
        const left = split ? Math.floor(inner * 0.46) : inner;
        const right = inner - left - 5;
        const lines: string[] = [...border.render(width)];
        const add = (s: string) => lines.push("  " + s);
        add(pair(accent(theme.bold("pi-context")) + muted("  /  ") + terminalSafe(panel.title), terminalSafe(panel.summary), inner));
        add("");
        add(tabs.map(tab => {
          const name = width < 55 ? tab.split(" ")[0].slice(0, 4) : tab;
          return tab === nav.tab ? accent(theme.bold("[" + name + "]")) : muted(name);
        }).join(width < 55 ? " " : "   "));
        add("");
        const help = ["↑↓ move", "Tab section", split ? "p hide" : "p preview",
          current?.children?.length ? "Enter fold/open" : current?.enter ? "Enter change" : "Enter read",
          current?.space ? "Space " + current.spaceLabel : "", panel.actions ? "a actions" : "", panel.save ? "Ctrl+S save" : "", panel.back ? "Esc back" : "Esc close"];
        const hints = wrapTextWithAnsi(muted(help.filter(Boolean).join(" · ")), inner);
        const note = current?.inherited ? "Off — disabled by parent; enable the parent first."
          : current?.state === "mixed" ? "Mixed — some descendants are disabled."
          : panel.note ?? current?.source ?? "No entries.";
        const footer = [...wrapTextWithAnsi(muted(terminalSafe(note)), inner).slice(0, 2), ...hints];
        height = Math.max(1, Math.min(16, tui.terminal.rows - lines.length - footer.length - 6));
        const start = Math.max(0, Math.min(index - Math.floor(height / 2), rows.length - height));
        const info = split && current ? [
          accent(theme.bold(terminalSafe(current.label))), muted(terminalSafe(current.source)), "",
          ...wrapTextWithAnsi(safeLines(current.raw.slice(0, 4096)), right),
        ] : [];
        const count = Math.min(height, Math.max(1, rows.length, Math.min(info.length, 12)));
        for (let i = 0; i < count; i++) {
          const at = start + i;
          const s = rows[at] ? renderRow(rows[at], at === index, left, !split && width >= 68) : "";
          add(!split ? s : s + " ".repeat(Math.max(0, left - visibleWidth(s))) + muted("  │  ") + (info[i] ?? ""));
        }
        add("");
        footer.forEach(add);
        lines.push(...border.render(width));
        return lines.map(line => fit(line, width));
      },
      invalidate() { border.invalidate(); text.invalidate(); },
      handleMouse(event) {
        if (event.type === "wheel" && event.wheelDelta) {
          if (detail) scroll.scrollBy(event.wheelDelta); else select(index + Math.sign(event.wheelDelta));
          return { handled: true, render: true };
        }
        return undefined;
      },
      handleInput(data: string) {
        const row = rows[index];
        const item = row?.item;
        if (keys.matches(data, "tui.select.cancel")) {
          if (detail) detail = false; else return done(panel.back);
        } else if (detail) {
          if (startup && keys.matches(data, "tui.input.tab")) read(item, !normalized);
          else if (keys.matches(data, "tui.select.up")) scroll.scrollBy(-1);
          else if (keys.matches(data, "tui.select.down")) scroll.scrollBy(1);
          else if (keys.matches(data, "tui.select.pageUp")) scroll.scrollBy(-scroll.viewportHeight);
          else if (keys.matches(data, "tui.select.pageDown")) scroll.scrollBy(scroll.viewportHeight);
          else if (matchesKey(data, "home")) scroll.scrollToStart();
          else if (matchesKey(data, "end")) scroll.scrollToEnd();
        } else if (keys.matches(data, "tui.input.tab")) return changeTab(1);
        else if (matchesKey(data, "shift+tab")) return changeTab(-1);
        else if (matchesKey(data, "p")) {
          if (tui.terminal.columns < 80 && item) read(item);
          else nav.split = !nav.split;
        } else if (matchesKey(data, "a") && panel.actions) return activate(() => panel.actions!(item?.id));
        else if (matchesKey(data, "ctrl+s") && panel.save) return activate(panel.save);
        else if (keys.matches(data, "tui.select.up")) select(index - 1);
        else if (keys.matches(data, "tui.select.down")) select(index + 1);
        else if (keys.matches(data, "tui.select.pageUp")) select(index - height);
        else if (keys.matches(data, "tui.select.pageDown")) select(index + height);
        else if (matchesKey(data, "home")) select(0);
        else if (matchesKey(data, "end")) select(rows.length - 1);
        else if (item) {
          if (matchesKey(data, "space") && item.space) return activate(item.space);
          if (matchesKey(data, "v")) read(item);
          else if (matchesKey(data, "left") || keys.matches(data, "app.tree.foldOrUp")) {
            if (item.children?.length && expanded.has(item.id)) fold(item);
            else if (row.parent) select(rows.indexOf(row.parent));
          } else if (matchesKey(data, "right") || keys.matches(data, "app.tree.unfoldOrDown")) {
            if (item.children?.length) {
              if (!expanded.has(item.id)) fold(item); else select(index + 1);
            } else read(item);
          } else if (keys.matches(data, "tui.select.confirm")) {
            if (item.children?.length) fold(item);
            else if (item.enter) return activate(item.enter);
            else read(item);
          }
        }
        tui.requestRender();
      },
    };
  });
}
