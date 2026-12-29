import { homedir } from "node:os";
import { sep } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { safeLines, terminalSafe } from "./capture.ts";
import { toTokens } from "./estimate.ts";
import type { Navigation, Panel, Row, RuleOption, Tab } from "./preview.ts";

export const tokens = (chars: number) => toTokens(chars).toLocaleString("en-US");
export function overrideBadge(theme: Pick<Theme, "fg">, delta: number | undefined, room: number) {
  const label = delta ? "Override " + (delta < 0 ? "−" : "+") + Math.abs(delta).toLocaleString("en-US") : "Override";
  return theme.fg(delta && delta > 0 ? "warning" : "success", label.length <= room ? label : "Override");
}

const listWidths: Record<Tab, number> = {
  Presets: 100, Startup: 88, Instructions: 80, Extensions: 80, Capture: 84, Live: 92, Settings: 86,
};
const shortTabs: Record<Tab, string> = {
  Presets: "Pres", Startup: "Start", Instructions: "Rules", Extensions: "Ext", Capture: "Rec", Live: "Live", Settings: "Set",
};
const currentBadge = "  Current";
const home = homedir() + sep;
const shortPath = (path: string) => path.startsWith(home) ? "~" + sep + path.slice(home.length) : path;
const fit = (s: string, width: number) => truncateToWidth(s, Math.max(1, width), "…");
const spaces = (n: number) => " ".repeat(Math.max(0, n));
const align = (s: string, width: number) => spaces(width - visibleWidth(s)) + s;

// Let long values (especially output paths) use the space left by short labels.
// For costs, truncate the label before the number: a partial count is misleading.
function pair(label: string, value: string, width: number, reserveLabel = Math.max(10, Math.floor(width / 2))) {
  const reserve = Math.min(visibleWidth(label), reserveLabel);
  const right = fit(value, width - reserve - 1);
  const left = fit(label, width - visibleWidth(right) - 1);
  return left + align(right, width - visibleWidth(left));
}

interface List {
  theme: Theme;
  nav: Navigation;
  tabs: readonly Tab[];
  panel: Panel;
  rows: Row[];
  index: number;
  expanded: Set<string>;
  max: number;
  width: number;
  available: number;
}

export function ruleText(theme: Theme, options: RuleOption[], compact = false) {
  return options.map(option => {
    const line = terminalSafe(compact ? option.label : option.text);
    return option.selected ? theme.bold(line) : line;
  }).join("\n");
}

export function menuHeader(theme: Theme, tabs: readonly Tab[], tab: Tab, width: number) {
  if (width < 40) return theme.fg("accent", theme.bold(`[${tab}]`));
  const strip = tabs.map(t => {
    const name = width >= 67 ? t : shortTabs[t];
    return t === tab ? theme.fg("accent", theme.bold(`[${name}]`)) : theme.fg("muted", name);
  }).join(width >= 79 ? "   " : " ");
  return (width >= 96 ? theme.bold("pi-context") + theme.fg("dim", "   │   ") : "") + strip;
}

export function renderList(list: List): { lines: string[]; height: number; split: boolean } {
  const { theme, nav, tabs, panel, rows, index, expanded, max, width, available } = list;
  const accent = (s: string) => theme.fg("accent", s);
  const muted = (s: string) => theme.fg("muted", s);
  const warn = (s: string) => theme.fg("warning", s);
  const good = (s: string) => theme.fg("success", s);
  const dim = (s: string) => theme.fg("dim", s);
  const { tab } = nav;
  const current = rows[index]?.item;
  const live = panel.live;
  const isRule = tab === "Instructions" && current?.id.startsWith("rule:");
  const hasExcerpt = tab === "Startup" || isRule;
  // Size settings and assignments by their content so long paths and model IDs
  // can use spare space. Four cells each for cursor/margin and the column gap.
  const assignment = (id: string) => id.startsWith("model:") || id === "assign";
  let limit = listWidths[tab];
  let labelWidth = 18, valueWidth = 0;
  if (tab === "Presets" || tab === "Capture" || tab === "Instructions") {
    for (const { item } of rows) {
      if (tab === "Presets" && !assignment(item.id)) continue;
      if (tab === "Instructions" && item.chars !== undefined) continue;
      const badge = item.badge === "current" ? currentBadge : "";
      const label = visibleWidth(terminalSafe(item.label) + badge);
      const value = terminalSafe(item.value ?? "");
      const size = visibleWidth(tab === "Instructions" ? shortPath(value) : value);
      limit = Math.max(limit, label + 8 + size);
      labelWidth = Math.max(labelWidth, label);
      valueWidth = Math.max(valueWidth, size, visibleWidth(item.section?.[1] ?? ""));
    }
    if (tab === "Capture") limit = Math.max(limit, labelWidth + 8 + valueWidth);
  }

  const room = Math.max(1, width - 4);
  const summaryWidth = Math.min(room, limit);
  const gutter = 5;
  // Move existing excerpts only if the full list and a readable pane fit.
  // Explicit previews can still share a narrower screen, favoring the list.
  const autoSide = hasExcerpt && room - summaryWidth - gutter >= 40;
  const split = !!current && width >= 80 && (live ? !!nav.live?.split : nav.split ?? autoSide);
  const left = split && !autoSide ? Math.min(summaryWidth, Math.max(room - gutter - 60, Math.floor(room * 0.57))) : summaryWidth;
  const right = split ? Math.min(80, room - left - gutter) : 0;
  const inner = split ? left + gutter + right : left;

  // Fall back to per-row sizing rather than trim text just to line up columns.
  const fits = labelWidth + 1 + valueWidth <= left - 4;
  const column = fits ? Math.min(labelWidth + 4, left - 4 - valueWidth) : labelWidth + 4;
  const alignAssignments = tab === "Presets" && fits;
  function fields(label: string, value: string) {
    return label + spaces(column - visibleWidth(label)) + value;
  }
  const compact = available < 15 || (available <= 18 && (tab === "Startup" || tab === "Extensions"));
  const header = [menuHeader(theme, tabs, tab, width)];
  if (!compact) header.push("");
  let title = terminalSafe(panel.title);
  let summary = terminalSafe(panel.summary);
  if (tab === "Settings") { title = theme.bold(title); summary = muted(summary); }
  if (tab === "Presets") title = good(theme.bold(title));
  if (tab === "Extensions" && !panel.save) title = warn(theme.bold(title));
  if (panel.delta !== undefined) {
    const { delta } = panel;
    const change = (delta < 0 ? "−" : "+") + Math.abs(delta).toLocaleString("en-US") + " vs Default";
    summary = theme.bold(summary) + (delta ? "   " + (delta < 0 ? good : warn)(change) : "");
  }
  if (tab === "Capture") summary = summary.startsWith("●") ? theme.fg("error", theme.bold(summary)) : muted(summary);
  if (panel.unsaved) {
    const marker = warn("● Unsaved");
    title = visibleWidth(title + summary + marker) + 3 <= summaryWidth ? title + "  " + marker : marker + "  " + title;
  }
  if (live && live.percent != null) {
    const used = accent(live.percent.toFixed(1) + "% used");
    const cells = summaryWidth - visibleWidth(title + summary + used) - 6;
    if (cells >= 8) {
      const n = Math.max(0, Math.min(cells, Math.round(cells * live.percent / 100)));
      title += "  " + theme.bold(summary) + "  " + accent("█".repeat(n)) + dim("░".repeat(cells - n));
      summary = used;
    } else if (summaryWidth >= visibleWidth(summary + used) + 2) {
      title = summary;
      summary = used;
    }
  }
  header.push(summary && visibleWidth(title + summary) + 7 <= summaryWidth
    ? title + dim("   │   ") + summary
    : pair(title, summary, summaryWidth, live ? Math.min(visibleWidth(title), Math.max(0, summaryWidth - visibleWidth(summary) - 1)) : undefined));
  if (panel.warning) header.push(...wrapTextWithAnsi(warn("⚠ " + terminalSafe(panel.warning)), inner).slice(0, 2));
  if (panel.banner) {
    const banner = tab === "Capture" ? warn("!  " + panel.banner) : muted(panel.banner);
    header.push(...wrapTextWithAnsi(banner, inner).slice(0, 2));
  }
  if (!compact) header.push("");

  function presetLabel(item: Row["item"], name: string, room: number) {
    const preset = item.preset;
    const launch = item.launchTools ? muted(" · " + item.launchTools) : "";
    if (preset === "template") {
      const purpose = muted("  " + terminalSafe(item.purpose ?? ""));
      const size = visibleWidth(name);
      const extra = visibleWidth(purpose + launch);
      // The hint repeats the purpose. Nothing else in the row explains its estimate.
      if (size + extra > room) return size + visibleWidth(launch) <= room ? name + launch : name;
      return name + spaces(Math.min(room - extra, 22) - size) + purpose + launch;
    }
    if (!preset) return name;
    const tight = left < 64;
    const branch = preset.branch ? muted((tight ? "" : "  ") + preset.branch + "─ ") : "";
    // Keep pending updates and active status visible before the override count.
    const available = room - visibleWidth(branch);
    const reserve = Math.min(6, visibleWidth(name));
    let active = item.badge === "active" ? good("  ✓ Active") : "";
    let updates = "";
    if (preset.updates) {
      const count = preset.updates;
      updates = warn(`  ⚠ ${count} update${count === 1 ? "" : "s"}`);
      if (visibleWidth(updates + active) + reserve > available) updates = warn(" ⚠ " + count);
      if (active && visibleWidth(updates + active) + reserve > available) active = good(" ✓");
    }
    // The tools explain the row's estimate, so they outlast the override count.
    const fits = (note: string) => visibleWidth(note + updates + active) + reserve <= available;
    const full = launch + muted(" · " + preset.note);
    const note = fits(full) ? full : fits(launch) ? launch : "";
    const suffix = note + updates + active;
    return branch + fit(name, available - visibleWidth(suffix)) + suffix;
  }

  function rowLine({ item, depth }: Row, active: boolean) {
    const tree = tab === "Startup" || tab === "Extensions" || (live && !live.flat) || (tab === "Instructions" && item.chars !== undefined);
    const arrow = item.children?.length ? expanded.has(item.id) ? "▾ " : "▸ " : "  ";
    const indent = tree ? "  ".repeat(Math.min(depth, 6)) + arrow : "";
    let label = terminalSafe(item.label);
    if (active) label = theme.bold(label);
    if (item.badge === "active" && !item.preset) label += good("  ✓ Active");
    if (item.badge === "current") label += accent(currentBadge);
    if (item.badge === "action") label = accent(label);
    if (item.badge === "warning") label = warn(label);
    if (item.state === "off" || (tab === "Extensions" && depth)) label = muted(label);
    let value = terminalSafe(item.value ?? "");
    const toggle = tab === "Settings" || tab === "Extensions" || (tab === "Instructions" && item.space);
    if (toggle && value === "on") value = good("● On");
    else if (toggle && value === "off") value = muted("○ Off");
    else if (toggle && value === "new") value = accent("○ New");
    else if (tab === "Instructions") value = shortPath(value);
    else if (item.badge === "warning") value = warn(value);
    if (tab === "Extensions" || (tab === "Instructions" && item.chars !== undefined)) {
      const cost = item.chars === undefined ? "—" : tokens(item.chars);
      const statusWidth = tab === "Instructions" ? 9 : left >= 50 ? 15 : item.override ? 0 : 12;
      value = cost + " " + align(value, statusWidth);
    } else if (live && item.liveTokens !== undefined) {
      const cost = item.liveTokens;
      const size = left >= 68 ? 16 : left >= 50 ? 9 : 0;
      const n = cost && size ? Math.max(1, Math.round(size * cost / max)) : 0;
      const bar = (depth ? muted : accent)("━".repeat(n)) + dim("·".repeat(size - n));
      const share = live.total ? (100 * cost / live.total).toFixed(1) + "%" : "—";
      value = bar + cost.toLocaleString("en-US").padStart(size ? 9 : 0) + (left >= 32 ? muted(share.padStart(8)) : "");
    } else if (item.chars !== undefined) {
      const size = tab === "Presets" ? 14 : 16;
      const n = item.chars ? Math.max(1, Math.round(size * item.chars / max)) : 0;
      const bar = left >= (tab === "Presets" ? 84 : 68) ? (depth ? muted : accent)("━".repeat(n)) + dim("·".repeat(size - n)) : "";
      const cost = bar + tokens(item.chars).padStart(bar ? 8 : 4);
      if (tab === "Presets") {
        const delta = value.startsWith("-") ? good(value) : value.startsWith("+") ? warn(value) : muted(value);
        value = cost + (left < 68 ? " " + delta : align(delta, 9));
      } else {
        const state = item.changed ? "⚠ Sent again" : item.inherited ? "Inherited" : item.state === "off" ? "Excluded" : item.state === "mixed" ? "Partial" : "";
        value = (state ? warn(state) + (bar ? "   " : " ") : "") + cost;
      }
    }
    const width = left - 4; // cursor and trailing space
    let reserve = live ? Math.max(1, width - visibleWidth(value) - 1) : item.chars === undefined ? undefined : 10;
    if (item.preset) {
      if (item.override) {
        // Leave room for a linked name, compact update count and active check.
        const pending = item.preset !== "template" && item.preset.updates;
        const budget = width - (pending ? 16 : 11);
        let badge = left >= 94 && !item.launchTools ? "Tool override  " : "Tool edit ";
        if (item.chars !== undefined && visibleWidth(badge + value) > budget) value = tokens(item.chars);
        if (pending && visibleWidth(badge + value) > budget) badge = "Tool ";
        value = good(badge) + value;
      }
      label = presetLabel(item, label, width - visibleWidth(value) - 1);
    } else if (item.override) {
      const gap = left >= 68 ? "   " : " ";
      const room = width - 1 - Math.min(18, visibleWidth(indent + label)) - visibleWidth(gap + value);
      value = overrideBadge(theme, item.override.delta, room) + gap + value;
      if (visibleWidth(value) > width - 5 && item.chars !== undefined) {
        value = overrideBadge(theme, undefined, 8) + " " + tokens(item.chars);
      }
      reserve = Math.max(2, Math.min(10, width - visibleWidth(value) - 1));
    }
    if (tab === "Capture" && (item.id === "open" || item.id === "capture")) value = accent(value);
    const columns = (tab === "Capture" && column + visibleWidth(value) <= width) || (alignAssignments && assignment(item.id));
    if (tab === "Settings") {
      const sample = width >= 52 ? muted(fit(terminalSafe(item.sample ?? ""), width - 32)) + "      " : "";
      value = sample + value + spaces(5 - visibleWidth(value));
    }
    const cells = columns ? fields(label, value) : pair(indent + label, value, width, reserve);
    const line = (active ? accent(" › ") : "   ") + cells + (columns ? spaces(width - visibleWidth(cells)) : "") + " ";
    return active ? theme.bg("selectedBg", line) : line;
  }

  const status = panel.status && (!panel.status.id || panel.status.id === current?.id) ? panel.status.text : undefined;
  const note = status ?? (current?.changed ? "The source text changed, so your exclusion no longer matches it."
    : current?.inherited ? "Excluded by parent. Restore the parent first."
    : current?.state === "mixed" ? "Partial: some items in this group are excluded."
    : current?.state === "off" ? "Excluded from startup. The source text is unchanged."
    : panel.note ?? current?.hint ?? panel.hint ?? (!current ? "No entries." : split && hasExcerpt ? undefined : shortPath(current.source)));
  const showRule = !split && isRule;
  const footer = !note || (showRule && !panel.note && !status) ? [] : wrapTextWithAnsi(muted(terminalSafe(note)), inner).slice(0, 2);
  // Wrap between shortcuts, never between a key and its action.
  const keys: string[] = [];
  function shortcuts(...pairs: [string, string | undefined][]) {
    let line = "";
    for (const [key, action] of pairs) {
      if (!action) continue;
      const hint = accent(theme.bold(key)) + " " + muted(action);
      if (line && visibleWidth(line) + visibleWidth(hint) + 4 > inner) {
        keys.push(line);
        line = "";
      }
      line += (line ? "    " : "") + hint;
    }
    if (line) keys.push(line);
  }
  const enter = current?.children?.length ? expanded.has(current.id) ? "collapse" : "expand"
    : current?.enter ? current.enterLabel ?? "change" : current ? "read" : undefined;
  if (panel.reset) {
    shortcuts(["↑↓", "move"], ["Space", "toggle"], ["r", "restore defaults"], ["Tab", "section"], ["Esc", "close"]);
  } else {
    shortcuts(["s", live && current && (live.flat ? "group by source" : "largest first")], ["e", current?.description && "edit description"], ["u", current?.use && current.useLabel], ["Enter", enter], ["Space", current?.space && current.spaceLabel],
      ["Ctrl+S", panel.save && (panel.saveLabel ?? "save preset")], ["z", panel.undo && "undo"], ["a", panel.actions && (panel.actionsLabel ?? "actions")]);
    const previewLabel = width < 80 ? "full view" : hasExcerpt ? (split ? "preview below" : "side preview")
      : split ? "hide preview" : "preview";
    shortcuts(["↑↓", current && "move"], ["Tab", "section"], ["p", current && previewLabel],
      ["v", current && width >= 80 ? "full view" : undefined], ["Esc", panel.back ? panel.backLabel ?? "presets" : "close"]);
  }
  // Section headings occupy screen lines, not keyboard positions. Compute the viewport
  // in screen lines so the selection stays visible even across several short groups.
  // On very short terminals, reserve a row for the selection before secondary hints.
  const footerLimit = Math.max(0, available - header.length - 2);
  const preview = current?.preview ?? current?.raw ?? "";
  const clipped = preview.length > 4096;
  const previewText = () => safeLines(preview.slice(0, 4096));
  function optionLines(options: RuleOption[], width: number, limit: number, more: string) {
    const lines = wrapTextWithAnsi(ruleText(theme, options), width);
    if (lines.length <= limit) return lines;
    // Prefer every choice over the extra hint. On very short screens share
    // a row rather than clipping the last (possibly selected) option.
    const labels = ruleText(theme, options, true).split("\n");
    const cell = Math.floor((width + 2) / labels.length) - 2;
    const rows = labels.length <= limit ? labels.map(label => fit(label, width))
      : [labels.map(label => fit(label, cell)).join("  ")];
    if (rows.length < limit) rows.push(accent(more));
    return rows;
  }
  const spare = footerLimit - footer.length - keys.length;
  if (showRule && footer.length < footerLimit) {
    const ruleRows = Math.max(1, spare);
    const width = Math.min(room, 104);
    const rule = current.ruleOptions ? optionLines(current.ruleOptions, width, ruleRows, "… v to read")
      : wrapTextWithAnsi(safeLines(current.raw), width);
    if (rule.length > ruleRows) rule.splice(ruleRows - 1, rule.length, accent("… v to read"));
    footer.push(...rule);
  } else if (!split && tab === "Startup" && preview && spare > 2) {
    // A branch can span the entire prompt. Leave two rows around the selection for context.
    const limit = Math.min(4, spare - 2);
    const excerpt = wrapTextWithAnsi(previewText().trimEnd(), inner);
    if (excerpt.length > limit || clipped) {
      const last = Math.min(limit, excerpt.length) - 1;
      excerpt.splice(last, excerpt.length, fit(excerpt[last] + "…", inner));
    }
    footer.push(...excerpt);
  }
  footer.push(...keys);
  footer.splice(footerLimit);
  const height = Math.max(1, available - header.length - footer.length - 1);
  const sections = rows.filter(row => row.item.section).length;
  const separate = rows.length + 2 * sections - 1 <= height;
  const body: (number | string)[] = [];
  let cursor = 0;
  rows.forEach(({ item }, at) => {
    if (item.section) {
      if (body.length && separate) body.push("");
      const [name, columns] = item.section;
      const heading = tab === "Settings" ? (left >= 56 ? "Current      Show " : "Show ") : live && left < 32 ? "≈ Tokens" : columns ?? "";
      const section = theme.bold(name.toUpperCase());
      body.push(muted(alignAssignments && assignment(item.id) ? "   " + fields(section, heading)
        : pair("   " + section, heading + " ", left)));
    }
    if (index === at) cursor = body.length;
    body.push(at);
  });
  const start = Math.max(0, Math.min(cursor - Math.floor(height / 2), body.length - height));
  const maxCount = Math.min(height, Math.max(body.length, 14));
  const info: string[] = [];
  const fullView = tab !== "Startup" || !current?.override ? "…  v full view"
    : current.description ? "…  e full override" : "…  Expand for tool details";
  if (split && current) {
    info.push(accent(theme.bold(fit(terminalSafe(current.label), right))),
      ...wrapTextWithAnsi(muted(terminalSafe(current.source)), right), "");
    // Prioritize the wording over the pane header. If even the whole pane
    // is too short, use the wider footer unless the user explicitly chose p.
    const autoRule = isRule && nav.split === undefined
      ? wrapTextWithAnsi(current.ruleOptions ? ruleText(theme, current.ruleOptions) : previewText(), right)
      : undefined;
    if (autoRule && autoRule.length > maxCount) return renderList({ ...list, nav: { ...nav, split: false } });
    // Before hiding the source, try a single line with the filename.
    const required = autoRule?.length ?? current.ruleOptions?.length;
    if (required && maxCount - info.length <= required) {
      const room = maxCount - required;
      info.length = room > 0 ? 1 : 0;
      if (room > 1) {
        const path = terminalSafe(shortPath(current.source));
        const source = visibleWidth(path) <= right ? path : ["…", ...path.split(sep).slice(-2)].join(sep);
        info.push(muted(fit(source, right)));
      }
    } else if (!required && hasExcerpt) info.splice(Math.max(0, maxCount - 2));
    const lines = autoRule ?? (current.ruleOptions ? optionLines(current.ruleOptions, right, maxCount - info.length, fullView)
      : wrapTextWithAnsi(previewText(), right));
    info.push(...lines);
  }
  const count = Math.min(maxCount, Math.max(1, body.length, info.length));
  const lines = [...header];
  for (let i = 0; i < count; i++) {
    const entry = body[start + i];
    const line = typeof entry === "number" ? rowLine(rows[entry], entry === index) : entry ?? "";
    const more = i === count - 1 && (info.length > count || clipped);
    lines.push(!split ? line : line + spaces(left - visibleWidth(line)) + dim("  │  ") + (more ? accent(fullView) : info[i] ?? ""));
  }
  const position = body.length > height ? `  ${index + 1} of ${rows.length}` : "";
  lines.push(dim("─".repeat(Math.max(0, inner - position.length))) + muted(position), ...footer);
  return { lines: lines.map(line => "  " + line), height, split };
}
