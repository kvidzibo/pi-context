import { getCurrentSystemMessage, getSystemMessageText } from "@earendil-works/pi-ai";
import { convertToLlm, estimateTokens, type ContextUsage, type SessionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Item, Navigation, Panel } from "./preview.ts";

const format = (n: number) => n.toLocaleString("en-US");
const firstLine = (text: string) => text.trimStart().slice(0, 120).split("\n", 1)[0];
type LiveItem = Item & { liveTokens: number };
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

// Use only the active, edited projection. No transcript copy is kept between menu visits.
export function liveSources(messages: SessionContext["messages"]) {
  const groups = new Map<string, LiveItem[]>();
  const calls = new Map<string, string>();
  let turn = 0, index = 0;
  function add(source: string, label: string, raw: string, tokens: number) {
    const entries = groups.get(source) ?? [];
    entries.push({ id: `entry:${index++}`, label, raw, liveTokens: tokens,
      source: source + (turn ? ` · Turn ${turn}` : "") });
    groups.set(source, entries);
  }

  // Pi stores later prompt sections and tool changes as patches, not additional copies.
  const system = getCurrentSystemMessage(messages);
  if (system) {
    const prompt = getSystemMessageText(system);
    if (prompt) add("Startup", "System instructions", prompt, Math.ceil(prompt.length / 4));
    if (system.toolsAdded?.length) {
      const tools = JSON.stringify(system.toolsAdded);
      add("Startup", "Tool declarations", JSON.stringify(system.toolsAdded, null, 2), Math.ceil(tools.length / 4));
    }
  }
  for (const original of messages) {
    if (original.role === "system") continue;
    // Use Pi's conversion for summaries, custom messages and ! / !! executions.
    const [message] = convertToLlm([original]);
    if (!message || message.role === "system") continue;
    if (message.role === "assistant") turn++;
    const raw = typeof message.content === "string" ? message.content : message.content.map(block => {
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
    const tokens = estimateTokens(message);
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
      case "custom": add("Custom", original.customType, raw, tokens); break;
      case "compactionSummary": add("Summaries", "Compaction", raw, tokens); break;
      case "branchSummary": add("Summaries", "Branch", raw, tokens); break;
    }
  }
  return [...groups].map(([name, children]) => {
    children.sort(bySize);
    const liveTokens = children.reduce((sum, child) => sum + child.liveTokens, 0);
    const raw = children.map(child => `${format(child.liveTokens).padStart(8)}  ${child.label}`).join("\n");
    return { id: `group:${name}`, label: `${name} (${children.length})`, source: name, raw, liveTokens, children };
  }).sort(bySize);
}

export function livePanel(messages: SessionContext["messages"], usage: ContextUsage | undefined, nav: Navigation): Panel {
  const groups = liveSources(messages);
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
  return {
    title: "Context window", summary: usage ? `${used} / ${format(usage.contextWindow)} tokens` : "Usage unavailable",
    live: { total, percent: usage?.percent, flat: state.flat, sort() {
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
