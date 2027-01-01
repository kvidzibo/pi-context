import { getCurrentSystemMessage, getSystemMessageText } from "@earendil-works/pi-ai";
import { convertToLlm, estimateTokens, type ContextUsage, type SessionContext, type SessionEntry, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { ruleSource, type Owner, type Sources } from "./sources.ts";
import { toTokens } from "./estimate.ts";
import type { Item, Navigation, Panel } from "./preview.ts";

const format = (n: number) => n.toLocaleString("en-US");
const firstLine = (text: string) => text.trimStart().slice(0, 120).split("\n", 1)[0];
interface Part { id: string; owner: Owner; label: string; raw: string; chars: number }
type LiveItem = Item & { liveTokens: number };
const IMAGE_TOKENS = 1200;
const bySize = (a: LiveItem, b: LiveItem) => b.liveTokens - a.liveTokens;

// Compaction can remove the first reply from the live projection. The branch
// retains it. Never substitute a later request when the first has no usage.
export function firstRequestUsage(branch: SessionEntry[]) {
  for (const entry of branch) {
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const usage = entry.message.usage;
    if (usage) {
      const { input, cacheRead, cacheWrite } = usage;
      const total = input + cacheRead + cacheWrite;
      if (total > 0 && [input, cacheRead, cacheWrite, total].every(n => Number.isSafeInteger(n) && n >= 0)) {
        return `First request · ${format(total)} input tokens (incl. ${format(cacheRead)} cache read · ${format(cacheWrite)} cache write)`;
      }
    }
    return "First request · Input usage unavailable";
  }
}

// Pi assumes four characters per token and a fixed size per image. Only text depends on the model.
function messageTokens(message: Parameters<typeof estimateTokens>[0]) {
  const images = "content" in message && Array.isArray(message.content) ? message.content.filter(block => block.type === "image").length : 0;
  const fixed = images * IMAGE_TOKENS;
  return fixed + toTokens((estimateTokens(message) - fixed) * 4);
}

// Use only the active, edited projection. No transcript copy is kept between menu visits.
export function liveSources(messages: SessionContext["messages"], sources?: Sources, tools: ToolInfo[] = [], hidden = new Set<string>()) {
  const groups = new Map<string, { name: string; children: LiveItem[] }>();
  const calls = new Map<string, string>();
  // Keep each ID when the session grows or compacts, so a refresh finds the selected row again.
  const ids = new Map<string, number>();
  let turn = 0, message: number | undefined;
  function add(source: string, label: string, raw: string, tokens: number, owner?: Owner, part = label) {
    const key = owner ? "extension:" + owner.id : source;
    const group = groups.get(key) ?? { name: owner?.name ?? source, children: [] };
    const id = `entry:${message ?? part}:${key}`;
    const copy = ids.get(id) ?? 0;
    ids.set(id, copy + 1);
    group.children.push({ id: `${id}:${copy}`, label, raw, liveTokens: tokens,
      source: source + (turn ? ` · Turn ${turn}` : "") });
    groups.set(key, group);
  }

  // Split an existing estimate, never round every contribution up separately.
  // Separators belong to the remainder (or the final entry if all are owned).
  function split(total: number, label: string, rest: string, parts: Part[]) {
    let used = 0;
    for (const [i, part] of parts.entries()) {
      const next = !rest && i === parts.length - 1 ? total : used + part.chars;
      add(part.owner.name, part.label, part.raw, toTokens(next) - toTokens(used), part.owner, part.id);
      used = next;
    }
    if (rest) add("Startup", label, rest, toTokens(total) - toTokens(used));
  }

  // Pi stores later prompt sections and tool changes as patches, not additional copies.
  const system = getCurrentSystemMessage(messages);
  if (system) {
    const prompt = getSystemMessageText(system);
    if (prompt) {
      const sections = { ...system.sections };
      const parts: Part[] = [];
      for (const [key, raw] of Object.entries(sections)) {
        if (!raw) continue;
        const claim = sources?.sections.get(key);
        if (claim) {
          parts.push({ id: "section:" + key, ...claim, raw, chars: raw.length });
          delete sections[key];
        } else if (sources && key === "rules") {
          sections[key] = raw.split("\n").filter(line => {
            const rule = ruleSource(sources, line);
            if (rule) parts.push({ id: "rule:" + line, ...rule, raw: line, chars: line.length });
            return !rule;
          }).join("\n");
        }
      }
      split(prompt.length, "System instructions", getSystemMessageText({ ...system, sections }), parts);
    }
    const declared = system.toolsAdded?.filter(tool => !hidden.has(tool.name));
    if (declared?.length) {
      const byName = new Map(tools.map(tool => [tool.name, tool.sourceInfo.path]));
      const parts: Part[] = [];
      const rest = declared.filter(tool => {
        const owner = sources?.paths.get(byName.get(tool.name) ?? "");
        if (owner) parts.push({ id: "tool:" + tool.name, owner, label: tool.name, raw: JSON.stringify(tool, null, 2), chars: JSON.stringify(tool).length });
        return !owner;
      });
      split(JSON.stringify(declared).length, "Tool declarations", rest.length ? JSON.stringify(rest, null, 2) : "", parts);
    }
  }
  for (const original of messages) {
    if (original.role === "system") continue;
    // Use Pi's conversion for summaries, custom messages and ! / !! executions.
    const [converted] = convertToLlm([original]);
    if (!converted || converted.role === "system") continue;
    message = original.timestamp;
    if (converted.role === "assistant") turn++;
    const raw = typeof converted.content === "string" ? converted.content : converted.content.map(block => {
      switch (block.type) {
        case "text": return block.text;
        case "image": return `[Image · ${block.mimeType}]`;
        case "thinking": return "[Thinking omitted]";
        case "toolCall": {
          const name = block.arguments.command ?? block.arguments.path ?? block.arguments.code;
          if (typeof name === "string") calls.set(block.id, firstLine(name));
          return `${block.name} ${JSON.stringify(block.arguments, null, 2)}`;
        }
      }
    }).join("\n");
    const tokens = messageTokens(converted);
    const label = firstLine(raw) || "(empty)";
    switch (original.role) {
      case "assistant": {
        const visible = original.content.find(block => block.type !== "thinking");
        const title = visible?.type === "toolCall" ? `Call ${visible.name}` : visible && firstLine(visible.text);
        add("Assistant", title || label, raw, tokens);
        break;
      }
      case "user": add("User", label, raw, tokens); break;
      case "toolResult": {
        const name = original.toolName;
        const source = ["bash", "read", "codemode", "write", "edit"].includes(name)
          ? name[0].toUpperCase() + name.slice(1) : `Tool: ${name}`;
        add(source, (original.isError ? "Error · " : "") + (calls.get(original.toolCallId) || label), raw, tokens);
        break;
      }
      case "bashExecution": add("Bash", firstLine(original.command), raw, tokens); break;
      case "custom": {
        const claim = sources?.messages.get(original.customType);
        add(claim ? original.customType : "Custom", claim?.label ?? original.customType, raw, tokens, claim?.owner);
        break;
      }
      case "compactionSummary": add("Summaries", "Compaction", raw, tokens); break;
      case "branchSummary": add("Summaries", "Branch", raw, tokens); break;
    }
  }
  return [...groups].map(([key, { name, children }]) => {
    children.sort(bySize);
    const liveTokens = children.reduce((sum, child) => sum + child.liveTokens, 0);
    const raw = children.map(child => `${format(child.liveTokens).padStart(8)}  ${child.label}`).join("\n");
    return { id: `group:${key}`, label: `${name} (${children.length})`, source: name, raw, liveTokens, children };
  }).sort(bySize);
}

export function livePanel(messages: SessionContext["messages"], usage: ContextUsage | undefined, nav: Navigation,
  sources?: Sources, tools?: ToolInfo[], hidden?: Set<string>, limitOf = (window: number) => window): Panel {
  const groups = liveSources(messages, sources, tools, hidden);
  const total = groups.reduce((sum, group) => sum + group.liveTokens, 0);
  const state = nav.live ??= { split: true, flat: false, expanded: new Set<string>() };
  const items: Item[] = state.flat ? groups.flatMap(group => group.children.map(child => ({
    ...child, label: `${group.source} · ${child.label}`,
  }))).sort(bySize) : groups;
  if (items.length) {
    items[0].section = [state.flat ? "Largest entries" : "Source", "≈ Tokens   Share"];
    if (!nav.selected.Live && !state.flat) {
      state.expanded.add(groups[0].id);
      nav.selected.Live = groups[0].children[0].id;
    }
  }
  const used = usage?.tokens == null ? "—" : format(usage.tokens);
  const window = usage?.contextWindow ?? 0;
  const limit = limitOf(window);
  return {
    title: "Context window", summary: usage ? `${used} / ${format(limit)} tokens` : "Usage unavailable",
    banner: limit < window ? `Compacts at ${format(limit)}. Pi keeps ${format(window - limit)} of ${format(window)} tokens free.` : undefined,
    live: { total, percent: usage?.tokens == null || !limit ? null : usage.tokens * 100 / limit, flat: state.flat, sort() {
      state.flat = !state.flat;
      if (state.flat) nav.selected.Live = undefined;
      else {
        const parent = groups.find(group => group.children.some(child => child.id === nav.selected.Live));
        if (parent) state.expanded.add(parent.id);
      }
    } },
    items, expanded: state.expanded,
    note: items.length ? `Read-only · Shares use ≈ ${format(total)} estimated tokens. Pi’s usage may differ.`
      : "No messages in context yet. Send a prompt to inspect the session.",
  };
}
