import { createHash } from "node:crypto";
import { stringify } from "yaml";
import { normalize } from "./normalize.ts";
import type { Exclusion } from "./preferences.ts";

export interface StartupTool { name: string; description?: string; parameters?: unknown }
export interface StartupMessage {
  role: string;
  customType?: string;
  timestamp?: number;
  content?: unknown;
  sections?: Record<string, string | null>;
  toolsAdded?: StartupTool[];
}
export interface PromptPreview {
  base: string;
  sections: { path: string; raw: string }[];
  guidelines: Map<string, string>;
}
export interface Branch {
  id: string;
  label: string;
  raw: string;
  /** Projected declaration; raw and exclusion identity always retain the original. */
  override?: { description: string; chars: number; parameters?: unknown };
  previewPath?: string;
  source: string;
  exclusion: Exclusion;
  children: Branch[];
}
// Round once per displayed tool or group, just like the description editor.
export const overrideCost = (chars: number, original: number) => ({ delta: Math.ceil(chars / 4) - Math.ceil(original / 4) });
export const exclusionKey = (value: Exclusion) => JSON.stringify([value.source, value.text, value.occurrence, value.count]);
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const quote = (text: string) => JSON.stringify(text.trim());

function positions(text: string, part: string): number[] {
  const result: number[] = [];
  if (!part) return result;
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + part.length)) result.push(at);
  return result;
}

// Keep fence spans opaque in both the main scan and structural lookaheads.
function fenceEnds(lines: string[]): Map<number, { end: number; closed: boolean }> {
  const ends = new Map<number, { end: number; closed: boolean }>();
  for (let i = 0; i < lines.length; i++) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i]);
    if (!marker) continue;
    const close = new RegExp(`^ {0,3}${marker[1][0]}{${marker[1].length},}\\s*$`);
    let end = i + 1;
    let closed = false;
    while (end < lines.length) {
      if (close.test(lines[end++])) { closed = true; break; }
    }
    ends.set(i, { end, closed });
    i = end - 1;
  }
  return ends;
}

/** Source-preserving reading tree. No YAML is ever converted back into instructions. */
export function textBranch(raw: string, source = "prompt", label = "system", depth = 0, preview?: PromptPreview): Branch {
  const lines = (preview?.base ?? raw).match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const fences = fenceEnds(lines);
  // Missing terminators make source tags ambiguous (including literal opening
  // tags that would change wrapper balance). A seemingly closed fence can also
  // have borrowed its terminator from the next file. Keep either range whole;
  // never offer granular exclusions under a guessed file/heading identity.
  const ambiguous = [...fences].some(([start, fence]) => {
    const body = lines.slice(start + 1, fence.closed ? fence.end - 1 : fence.end).join("");
    return fence.closed
      ? /^ {0,3}<\/project_instructions>\s*\n[\s\S]*?^ {0,3}<project_instructions\b/m.test(body)
      : /^ {0,3}<\/?[\w:.-]+(?:\s[^<>]*)?>\s*$/m.test(body);
  });
  const children: Branch[] = [];
  for (let i = 0; i < lines.length && depth < 64 && !ambiguous;) {
    const start = i;
    const line = lines[i].trim();
    const structural = /^ {0,3}\S/.test(lines[i]);
    const open = structural && /^<([\w:.-]+)(?:\s[^<>]*)?>$/.exec(line);
    const heading = structural && /^(#{1,6})\s+(.+)$/.exec(line);
    const fence = fences.get(i);
    let end = i + 1;
    let name = `text: ${quote(lines[i])}`;
    let childSource = source;
    if (fence) {
      end = fence.end;
      name = "code: |";
    } else if (open) {
      let balance = 1;
      while (end < lines.length && balance) {
        const fence = fences.get(end);
        // An unterminated example cannot hide the enclosing source delimiter.
        // Its body is parsed again within that wrapper's bounded raw range.
        if (fence?.closed) { end = fence.end; continue; }
        const candidateLine = lines[end++];
        if (!/^ {0,3}\S/.test(candidateLine)) continue;
        const candidate = candidateLine.trim();
        if (candidate === `</${open[1]}>`) balance--;
        else if (new RegExp(`^<${open[1]}(?:\\s[^<>]*)?>$`).test(candidate)) balance++;
      }
      if (balance) end = i + 1;
      else {
        const path = open[1] === "project_instructions" ? /\bpath="([^"]+)"/.exec(line)?.[1] : undefined;
        childSource = path ? `file:${path}` : source === "prompt" ? `section:${open[1]}` : source;
        name = path ? `file: ${quote(path)}` : `${open[1]}:`;
      }
    } else if (heading) {
      while (end < lines.length) {
        const fence = fences.get(end);
        if (fence) { end = fence.end; continue; }
        const next = /^ {0,3}(#{1,6})\s+/.exec(lines[end]);
        if (next && next[1].length <= heading[1].length) break;
        end++;
      }
      name = `heading: ${quote(heading[2])}`;
    }
    // Wrapper delimiters have no significant trailing line break. This keeps their
    // identity stable when Pi moves a section between the head and a later patch.
    const joined = lines.slice(start, end).join("");
    const text = open && end > start + 1 ? joined.replace(/\r?\n$/, "") : joined;
    if (text.trim()) {
      let child: Branch;
      if (end > start + 1 && !fence) {
        // Parse the body, retaining wrappers in the selectable parent range.
        const body = lines.slice(start + 1, open ? end - 1 : end).join("");
        child = textBranch(body, childSource, name, depth + 1);
        child.raw = text;
        child.label = name;
      } else child = { id: "", label: name, raw: text, source: childSource, exclusion: { source: childSource, text, occurrence: 0, count: 1 }, children: [] };
      children.push(child);
    }
    i = end;
  }
  if (ambiguous && !preview?.sections.length) label = "Unsplit context (ambiguous source delimiters)";
  // Explicit preview boundaries are known even if a heading or malformed
  // fence in the base would otherwise absorb the following sections.
  if (preview) {
    if (ambiguous && preview.sections.length) children.push(textBranch(preview.base));
    const rules = children.find(child => child.source === "section:rules");
    for (const rule of rules?.children ?? []) {
      const path = preview.guidelines.get(rule.raw.trimEnd());
      if (path) rule.previewPath = path;
    }
    for (const { path, raw } of preview.sections) {
      const section = textBranch(raw).children[0];
      if (section) children.push({ ...section, previewPath: path });
    }
  }
  const root: Branch = children.length === 1 && children[0].raw === raw && children[0].source === source
    ? { ...children[0], label }
    : { id: "", label, raw, source, exclusion: { source, text: raw, occurrence: 0, count: 1 }, children };
  // Each source boundary owns its own match space; nested branches share that space.
  function assign(node: Branch, owner: Branch, at: number) {
    if (node.source !== owner.source) { owner = node; at = 0; }
    const found = positions(owner.raw, node.raw);
    node.exclusion = { source: node.source, text: node.raw, occurrence: Math.max(0, found.indexOf(at)), count: Math.max(1, found.length) };
    node.id = hash(exclusionKey(node.exclusion));
    let cursor = node.raw === owner.raw ? 0 : at;
    for (const child of node.children) {
      const next = owner.raw.indexOf(child.raw, cursor);
      assign(child, owner, next);
      cursor = next + child.raw.length;
    }
  }
  assign(root, root, 0);
  return root;
}

function promptParts(message: StartupMessage): string[] {
  const content = typeof message.content === "string" ? message.content : Array.isArray(message.content)
    ? message.content.filter((block) => block.type === "text").map((block) => block.text as string).join("\n") : "";
  return [content, ...Object.values(message.sections ?? {}).filter((text): text is string => text !== null)].filter(Boolean);
}

const messageSource = (message: StartupMessage) => message.role === "custom" ? `message:${message.customType ?? "custom"}` : "prompt";

function prefix(messages: StartupMessage[]): StartupMessage[] {
  const end = messages.findIndex((message) => message.role === "user");
  return messages.slice(0, end < 0 ? undefined : end);
}

function customTrees(messages: StartupMessage[]): Map<StartupMessage, Branch> {
  const roots = new Map<StartupMessage, Branch>();
  for (const message of prefix(messages)) {
    if (message.role !== "custom") continue;
    const source = messageSource(message);
    roots.set(message, textBranch(promptParts(message).join("\n\n"), source, `message: ${quote(message.customType ?? "custom")}`));
  }
  const all = [...roots.values()];
  for (let index = 0; index < all.length; index++) {
    const root = all[index];
    for (const node of flatten([root]).filter((node) => node.source === root.source)) {
      let earlier = 0;
      let count = 0;
      for (let other = 0; other < all.length; other++) {
        if (all[other].source !== root.source) continue;
        const matches = positions(all[other].raw, node.raw).length;
        count += matches;
        if (other < index) earlier += matches;
      }
      node.exclusion = { ...node.exclusion, occurrence: earlier + node.exclusion.occurrence, count };
      node.id = hash(exclusionKey(node.exclusion));
    }
  }
  return roots;
}

export function branches(messages: StartupMessage[], override?: (tool: StartupTool) => StartupTool, preview?: PromptPreview): Branch[] {
  const result: Branch[] = [];
  const custom = customTrees(messages);
  for (const message of messages) {
    if (message.role === "user") break;
    if (message.role !== "system" && message.role !== "custom") continue;
    const text = promptParts(message).join("\n\n");
    if (text) result.push(custom.get(message) ?? textBranch(text, "prompt", "system:", 0, preview));
    for (const tool of message.toolsAdded ?? []) {
      const raw = JSON.stringify(tool);
      const exclusion = { source: `tool:${tool.name}`, text: raw, occurrence: 0, count: 1 };
      const node: Branch = { id: hash(exclusionKey(exclusion)), label: `tool: ${quote(tool.name)}`, raw, source: exclusion.source, exclusion, children: [] };
      const changed = override?.(tool);
      if (changed && changed !== tool) node.override = {
        description: changed.description ?? "", chars: JSON.stringify(changed).length,
        parameters: changed.parameters !== tool.parameters ? changed.parameters : undefined,
      };
      result.push(node);
    }
  }
  return result;
}

export function flatten(nodes: Branch[]): Branch[] { return nodes.flatMap((node) => [node, ...flatten(node.children)]); }
export function normalizedText(raw: string): string {
  return stringify(normalize(raw), { lineWidth: 0, blockQuote: "literal" });
}

// If all tool rows are individually off, omit Pi's otherwise empty boilerplate.
// Require the full stock shape: never discard a custom footer or other guidance.
export function emptyToolSummary(node: Branch, off: Set<string>) {
  if (node.source !== "section:tools" || !node.raw.startsWith("<tools>\n- ")) return false;
  const rows = node.children.slice(0, -1);
  return rows.length > 0 && node.children.every(child => off.has(exclusionKey(child.exclusion))) &&
    rows.every(row => row.raw.startsWith("- ")) &&
    node.raw === "<tools>\n" + rows.map(row => row.raw).join("") + "\nAdditional tools may be available.\n</tools>";
}

/** Apply exact startup matches and system patches, never user/assistant/tool-result content. */
export function filterStartup<T extends StartupMessage>(messages: T[], disabled: Exclusion[], startup?: StartupMessage[]): T[] {
  if (!disabled.length) return messages;
  const keys = new Set(disabled.map(exclusionKey));
  const custom = customTrees(startup ? prefix(messages).filter((message) => startup.some((initial) =>
    initial.role === "custom" && initial.customType === message.customType && initial.timestamp === message.timestamp)) : messages);
  let beforeUser = true;
  return messages.flatMap((message) => {
    if (message.role === "user") beforeUser = false;
    const customRoot = beforeUser ? custom.get(message) : undefined;
    if (message.role !== "system" && !customRoot) return message;
    const root = customRoot ?? textBranch(promptParts(message).join("\n\n"));
    const ranges: [number, number][] = [];
    function visit(node: Branch, start: number) {
      if (keys.has(exclusionKey(node.exclusion)) || emptyToolSummary(node, keys)) {
        ranges.push([start, start + node.raw.length]);
        return;
      }
      let cursor = 0;
      for (const child of node.children) {
        const at = node.raw.indexOf(child.raw, cursor);
        visit(child, start + at);
        cursor = at + child.raw.length;
      }
    }
    visit(root, 0);
    let offset = 0;
    const filter = (text: string, separator = 2, keepEmpty = false) => {
      if (!text && !keepEmpty) return text;
      const start = offset;
      offset += text.length + separator;
      let cursor = 0;
      let output = "";
      for (const [from, to] of ranges) {
        if (to <= start || from >= start + text.length) continue;
        output += text.slice(cursor, Math.max(0, from - start));
        cursor = Math.min(text.length, to - start);
      }
      return output + text.slice(cursor);
    };
    let content = message.content;
    if (typeof content === "string") content = filter(content);
    else if (Array.isArray(content)) {
      const textBlocks = content.filter((block) => block.type === "text");
      if (textBlocks.map((block) => block.text).join("\n")) {
        let index = 0;
        content = content.map((block) => block.type === "text"
          ? { ...block, text: filter(block.text, ++index === textBlocks.length ? 2 : 1, true) } : block);
      }
    }
    if (message.role === "custom" && (content === "" || (Array.isArray(content) && content.every((block) => block.type === "text" && !block.text)))) return [];
    return { ...message,
      content,
      ...(message.sections ? { sections: Object.fromEntries(Object.entries(message.sections).map(([name, text]) =>
        [name, text === null ? null : filter(text)])) } : {}),
      ...(message.toolsAdded ? { toolsAdded: message.toolsAdded.filter((tool) => !keys.has(exclusionKey({ source: `tool:${tool.name}`, text: JSON.stringify(tool), occurrence: 0, count: 1 }))) } : {}),
    };
  });
}
