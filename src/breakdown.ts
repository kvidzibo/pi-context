import { basename, dirname } from "node:path";
import type { Theme, ToolInfo } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { terminalSafe } from "./capture.ts";
import { currentRatio, toTokens } from "./estimate.ts";
import { overrideBadge } from "./layout.ts";
import type { Exclusion } from "./preferences.ts";
import { emptyToolSummary, flatten, matchKey, overrideCost, type Branch } from "./startup.ts";
import { coreTool, startupSources, type Sources } from "./sources.ts";
import { extensionName } from "./tree.ts";

interface Row { label: string; tokens: number; tools?: number; override?: { delta: number }; pinned?: boolean }
interface Cost { label: string; chars: number; tools?: number; overrideChars?: number }
const BASE = "Base prompt & rules";
// Extension names cannot contain control characters, so this key is never shared.
const MODEL_RULES = "\0model_rules";
const LIMIT = 8;
export interface Breakdown { preset: string; extensions: Row[]; prompt: Row[]; pending: boolean; ratio: number }

// Count each character once, including wrappers and separators owned by a parent.
// Never use prompt text, headings, messages or tool schemas as session entry labels.
export function startupCosts(roots: Branch[], tools: ToolInfo[], disabled: Exclusion[], agentDir: string, replacement?: string, sources?: Sources, fileRules: string[] = []) {
  const ruleLines = new Set(fileRules.map(rule => "- " + rule));
  // Custom prompts get a separate section; their own <rules> are not from rule files.
  const ruleSection = flatten(roots).some(node => node.source === "section:model_rules") ? "section:model_rules" : "section:rules";
  const owners = startupSources(roots, sources);
  const off = new Set(disabled.map(matchKey));
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  const overridden = new Map<string, string>();
  const extensions = new Map<string, Cost>();
  const prompt = new Map<string, Cost>();
  let instructions = 0, declarations = 0, messages = 0;

  function visit(node: Branch, label: string): number {
    if (off.size && (off.has(matchKey(node.exclusion)) || emptyToolSummary(node, off))) return 0;
    const claim = owners.get(node);
    if (claim) label = claim.owner.name;
    else if (label === BASE) {
      if (node.previewPath) label = extensionName(node.previewPath);
      else if (node.source.startsWith("file:")) {
        const path = node.source.slice(5);
        label = dirname(path) === agentDir ? "Global " + basename(replacement ?? path) : "Project instructions";
      } else if (node.source === "section:skills") label = "Skills";
      else if (node.source === ruleSection && ruleLines.has(node.raw.trimEnd())) label = MODEL_RULES;
    }
    const own = node.raw.length - node.children.reduce((sum, child) => sum + child.raw.length, 0);
    if (own) {
      const row = prompt.get(label) ?? { label, chars: 0 };
      row.chars += own;
      prompt.set(label, row);
    }
    return own + node.children.reduce((sum, child) => sum + visit(child, label), 0);
  }

  for (const root of roots) {
    if (root.source.startsWith("tool:")) {
      if (off.has(matchKey(root.exclusion))) continue;
      const tool = byName.get(root.source.slice(5))!;
      const core = coreTool(tool.name, tool.sourceInfo);
      const rows = core ? prompt : extensions;
      const key = core ? "Core tools" : tool.sourceInfo.path;
      const row = rows.get(key) ?? { label: core ? key : sources?.paths.get(key)?.name ?? extensionName(key), chars: 0 };
      const size = root.override?.chars ?? root.raw.length;
      row.chars += size;
      if (root.override) {
        overridden.set(tool.name, tool.sourceInfo.path);
        row.overrideChars = (row.overrideChars ?? 0) + size - root.raw.length;
      }
      row.tools = (row.tools ?? 0) + 1;
      rows.set(key, row);
      declarations += size;
    } else if (root.source.startsWith("message:")) {
      messages += visit(root, "Startup messages");
    } else instructions += visit(root, BASE);
  }
  // Give spare tokens to the largest fractions so both blocks add up to
  // the Presets estimate instead of rounding every source up independently.
  const chars = instructions + declarations + messages;
  const costs = [...extensions.values(), ...prompt.values()];
  const ratio = currentRatio();
  const spare = toTokens(chars) - costs.reduce((sum, row) => sum + Math.floor(row.chars / ratio), 0);
  const roundUp = new Set(costs.sort((a, b) => b.chars % ratio - a.chars % ratio).slice(0, spare));
  const sorted = (rows: Map<string, Cost>): Row[] => [...rows.values()].sort((a, b) => b.chars - a.chars)
    .map(row => ({ ...(row.label === MODEL_RULES ? { label: "Model rules", pinned: true } : { label: row.label }), tools: row.tools,
      tokens: Math.floor(row.chars / ratio) + Number(roundUp.has(row)),
      override: row.overrideChars === undefined ? undefined : overrideCost(row.chars, row.chars - row.overrideChars) }));
  return { chars, ratio, instructions, declarations, messages, overridden, extensions: sorted(extensions), prompt: sorted(prompt) };
}

export function renderBreakdown(data: Breakdown, width: number, theme: Pick<Theme, "fg" | "bold">): string[] {
  if (width < 1) return [""];
  const margin = width >= 44 ? "  " : "";
  const inner = Math.min(116, width - 2 * margin.length);
  const wide = width >= 80;
  const gap = "      ";
  const column = wide ? Math.floor((inner - gap.length) / 2) : inner;
  const muted = (s: string) => theme.fg("muted", s);
  const accent = (s: string) => theme.fg("accent", s);
  const count = (n: number) => n.toLocaleString("en-US");
  const sum = (rows: Row[]) => rows.reduce((total, row) => total + row.tokens, 0);
  const largest = (rows: Row[]) => rows.reduce((max, row) => Math.max(max, row.tokens), 1);
  const max = Math.max(largest(data.extensions), largest(data.prompt));
  const bars = column >= 35 ? Math.min(12, column - 30) : 0;
  function pair(left: string, right: string, size: number) {
    const room = size - visibleWidth(right);
    if (room <= 1) return truncateToWidth(right, size, "");
    const label = truncateToWidth(left, room - 1, "…");
    return label + " ".repeat(room - visibleWidth(label)) + right;
  }
  function block(title: string, rows: Row[]) {
    const lines = [pair(theme.bold(title), theme.bold(theme.fg("success", "≈ " + count(sum(rows)))), column),
      theme.fg("dim", "─".repeat(column))];
    if (!rows.length) lines.push(muted("None"));
    // Model rules are usually tiny; keep them visible in place of the last row.
    const pinned = rows.slice(LIMIT).find(row => row.pinned);
    for (const row of pinned ? [...rows.slice(0, LIMIT - 1), pinned] : rows.slice(0, LIMIT)) {
      const tools = row.tools ? muted(` (${row.tools})`) : "";
      const n = row.tokens ? Math.max(1, Math.round(bars * row.tokens / max)) : 0;
      const bar = bars ? accent("━".repeat(n)) + theme.fg("dim", "·".repeat(bars - n)) : "";
      const label = terminalSafe(row.label) + tools;
      const cost = count(row.tokens);
      const badge = row.override && overrideBadge(theme, row.override.delta, column - cost.length - 3 - visibleWidth(label));
      lines.push(pair(label, badge ? badge + "  " + cost : bar + cost.padStart(bars ? 9 : 1), column));
    }
    if (rows.length > LIMIT) lines.push(muted(`+${rows.length - LIMIT} more`));
    return lines;
  }
  const left = block("Extension tools", data.extensions);
  const right = block("Prompt context", data.prompt);
  const body = wide ? Array.from({ length: Math.max(left.length, right.length) }, (_, i) => {
    const first = left[i] ?? "";
    return first + " ".repeat(column - visibleWidth(first)) + gap + (right[i] ?? "");
  }) : [...left, "", ...right];
  const prefix = inner >= 48 ? theme.bold(accent("pi-context")) + muted("  /  ") : "";
  const title = prefix + theme.bold("Startup") + muted("  · " + terminalSafe(data.preset));
  const total = theme.bold("≈ " + count(sum(data.extensions) + sum(data.prompt)) + " tokens");
  const hint = accent("/pi-context") + muted(" then ") + accent("Enter") + muted(data.pending ? " to reload" : " to inspect");
  const note = data.pending ? theme.fg("warning", "Preset estimate · reload extensions") : muted((inner >= 38 ? "Before first request · " : "") + `≈ ${data.ratio} chars/token`);
  const footer = inner >= 72 ? [pair(hint, note, inner)] : [hint, note];
  return [pair(title, total, inner), "", ...body, "", ...footer].map(line => line ? margin + truncateToWidth(line, inner) : "");
}
