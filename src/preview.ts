import { DynamicBorder, type ExtensionCommandContext, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { ScrollView, Text, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { renderList, ruleText } from "./layout.ts";
import { editDescription } from "./description-editor.ts";
import type { Preset } from "./preferences.ts";
import { normalizedText } from "./startup.ts";
import { safeLines, terminalSafe } from "./capture.ts";

export const tabs = ["Presets", "Startup", "Instructions", "Extensions", "Capture", "Live", "Settings"] as const;
export type Tab = typeof tabs[number];
const presetTabs: readonly Tab[] = ["Startup", "Instructions", "Extensions"];
/** Tab stays within the menu's own tabs, or within those of an open preset. */
export const tabsBeside = (tab: Tab): readonly Tab[] => tabs.filter(t => presetTabs.includes(t) === presetTabs.includes(tab));
/** Tabs that don't edit the preset draft. */
export const isUtility = (tab: Tab) => tab === "Capture" || tab === "Live" || tab === "Settings";
export interface Navigation {
  tab: Tab;
  split?: boolean; // Unset until p overrides the responsive layout.
  live?: { split: boolean; flat: boolean; expanded: Set<string> };
  selected: Partial<Record<Tab, string>>;
}
export type Action = () => void | Promise<void>;
export interface RuleOption {
  text: string;
  label: string;
  selected: boolean;
}
export interface Item {
  id: string;
  label: string;
  value?: string;
  sample?: string;
  section?: [title: string, columns?: string];
  badge?: "active" | "current" | "action" | "warning";
  /** One line on what a template is for. */
  purpose?: string;
  preset?: "template" | { branch?: "├" | "└"; note: string; updates?: number };
  /** Named when the estimate uses these tools instead of the session's. */
  launchTools?: string;
  enterLabel?: string;
  hint?: string;
  preview?: string;
  ruleOptions?: RuleOption[];
  description?: { preset: Preset; tool: ToolInfo };
  override?: { delta?: number };
  source: string;
  raw: string;
  chars?: number;
  /** The part of chars that is turned on. */
  selectedChars?: number;
  liveTokens?: number;
  state?: "on" | "off" | "mixed";
  inherited?: boolean;
  /** Characters an exclusion saves. */
  savedChars?: number;
  /** Turned on, but the preset leaves its text out of the request. */
  unsent?: boolean;
  /** Choose an option by its number. 0 turns the rule off. */
  pick?: (n: number) => void | Promise<void>;
  /** An exclusion covered this text until it changed. */
  changed?: boolean;
  children?: Item[];
  enter?: Action;
  /** Enter only opens a preset's tabs, which is safe during a response. */
  opens?: boolean;
  space?: Action;
  spaceLabel?: string;
  use?: Action;
  useLabel?: string;
}
export interface Panel {
  title: string;
  summary: string;
  items: Item[];
  note?: string;
  hint?: string;
  banner?: string;
  warning?: string;
  /** What just happened, shown while the row it happened on stays selected. */
  status?: { id?: string; text: string };
  /** Signed token difference from Default. */
  delta?: number;
  startupChars?: number;
  live?: { total: number; percent?: number | null; flat: boolean; sort: Action };
  unsaved?: boolean;
  /** Name of the unsaved draft on tabs whose title doesn't show it. */
  draft?: string;
  actionsLabel?: string;
  saveLabel?: string;
  expanded?: Set<string>;
  onExpand?: () => void;
  actions?: (id?: string) => void | Promise<void>;
  save?: Action;
  reset?: Action;
  undo?: Action;
  back?: Action;
  /** Receives a callback that shows a newer version of this panel. */
  watch?: (show: (next: Panel) => void) => void;
}
export { tokens } from "./layout.ts";

// Native Yes/No dialogs initially highlight Yes. Put the safe action first for destructive operations.
export async function confirmAction(ctx: ExtensionCommandContext, prompt: string, action: string, cancel = "Cancel") {
  return await ctx.ui.select(prompt, [cancel, action]) === action;
}

const fit = (s: string, n: number) => truncateToWidth(s, Math.max(1, n));
export type Row = { item: Item; depth: number; parent?: Row };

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
    // Include collapsed rows so expanding keeps the scale.
    const scale = (items: Item[]): number => items.reduce((max, item) =>
      Math.max(max, item.liveTokens ?? item.chars ?? 0, item.children ? scale(item.children) : 0), 1);
    const largest = () => startup || nav.tab === "Presets" || panel.live ? scale(panel.items) : 1;
    let max = largest();
    let rows: Row[] = [];
    let index = 0;
    let detail = false;
    let normalized = false;
    let height = 1;
    let split = false;
    let newer: Panel | undefined;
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
    function show(next: Panel) {
      panel = next;
      newer = undefined;
      max = largest();
      rebuild();
      tui.requestRender();
    }
    // Updating in place keeps another extension's dialog on top. An open entry stays until it closes.
    panel.watch?.(next => { if (detail) newer = next; else show(next); });
    function fold(item: Item) {
      if (expanded.has(item.id)) expanded.delete(item.id); else expanded.add(item.id);
      panel.onExpand?.();
      rebuild();
    }
    function read(item: Item, yaml = false) {
      detail = true;
      normalized = yaml;
      // A compact rule pane may shorten the source. Let it wrap and scroll here.
      text.setText(item.ruleOptions
        ? muted("Source: " + terminalSafe(item.source)) + "\n" + ruleText(theme, item.ruleOptions)
        : safeLines(yaml ? normalizedText(item.raw) : item.raw));
      scroll.scrollToStart();
    }
    function reader(width: number, row: Row) {
      const path = [row.item.label];
      for (let parent = row.parent; parent; parent = parent.parent) path.unshift(parent.item.label);
      const header = [
        ...border.render(width),
        (row.item.override ? theme.fg("accent", " Override ·") : "") + accent(" " + terminalSafe(path.join(" › "))),
        ...(row.item.ruleOptions ? [] : [muted(" Source: " + terminalSafe(row.item.source))
          + (row.item.state === "off" ? theme.fg("warning", "   ·   Excluded from startup") : "")]),
        ...(startup ? [(normalized ? muted("  Original text   ") + accent(theme.bold("[Normalized YAML]"))
          : accent(theme.bold(" [Original text]")) + muted("   Normalized YAML")) + muted("   ·   Tab to switch"), ""] : []),
      ];
      const lines = scroll.render(width);
      const viewport = Math.max(1, tui.terminal.rows - header.length - 8);
      scroll.updateLayout(lines.length, viewport, () => tui.requestRender());
      const start = scroll.scrollTop;
      return [...header, ...lines.slice(start, start + viewport),
        muted(` ${start + 1}–${Math.min(start + viewport, lines.length)}/${lines.length} · Read-only${startup ? "; exclusions not applied" : ""}`),
        muted(" ↑↓ scroll · PgUp/PgDn page · Esc back"), ...border.render(width)];
    }
    const activate = (action: Action) => {
      // Capture, Live and Settings work during a response. Only saving the draft has to wait.
      const item = rows[index]?.item;
      const waits = isUtility(nav.tab) ? action === panel.save
        : nav.tab === "Presets" ? !(item?.opens && action === item.enter) : startup || panel.save;
      if (waits && !ctx.isIdle()) {
        ctx.ui.notify("Wait for the current response before changing context.", "warning");
        return;
      }
      done(action);
    };
    const siblings = tabsBeside(nav.tab);
    const changeTab = (step: number) => done(() => {
      nav.tab = siblings[(siblings.indexOf(nav.tab) + step + siblings.length) % siblings.length];
    });

    return {
      capturesViewportInput: true,
      render(width: number) {
        const row = rows[index];
        if (detail && row) return reader(width, row).map(line => fit(line, width));
        const edges = border.render(width);
        const list = renderList({ theme, nav, tabs: siblings, panel, rows, index, expanded, max, width,
          available: tui.terminal.rows - 4 - 2 * edges.length });
        height = list.height;
        split = list.split;
        return [...edges, ...list.lines, ...edges].map(line => fit(line, width));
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
          if (!detail) return done(panel.back);
          detail = false;
          if (newer) show(newer);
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
        else if (matchesKey(data, "r") && panel.reset) return activate(panel.reset);
        else if (matchesKey(data, "p") && item) {
          if (tui.terminal.columns < 80) read(item);
          else if (panel.live && nav.live) nav.live.split = !nav.live.split;
          else nav.split = !(nav.split ?? split);
        } else if (matchesKey(data, "s") && panel.live && item) return done(panel.live.sort);
        else if (matchesKey(data, "e") && item?.description && panel.save) {
          return activate(() => editDescription(ctx, item, panel, siblings));
        } else if (matchesKey(data, "a") && panel.actions) return activate(() => panel.actions!(item?.id));
        else if (matchesKey(data, "z") && panel.undo) return activate(panel.undo);
        else if (matchesKey(data, "u") && item?.use) return activate(item.use);
        else if (matchesKey(data, "ctrl+s") && panel.save) return activate(panel.save);
        else if (keys.matches(data, "tui.select.up")) select(index - 1);
        else if (keys.matches(data, "tui.select.down")) select(index + 1);
        else if (keys.matches(data, "tui.select.pageUp")) select(index - height);
        else if (keys.matches(data, "tui.select.pageDown")) select(index + height);
        else if (matchesKey(data, "home")) select(0);
        else if (matchesKey(data, "end")) select(rows.length - 1);
        else if (item) {
          if (matchesKey(data, "space") && item.space) return activate(item.space);
          if (item.pick && /^\d$/.test(data) && Number(data) <= item.ruleOptions!.length) return activate(() => item.pick!(Number(data)));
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
