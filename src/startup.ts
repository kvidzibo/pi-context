import { createHash } from "node:crypto";
import { stringify } from "yaml";
import { toTokens } from "./estimate.ts";
import { column, openFence } from "./fence.ts";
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
  toolsRemoved?: { name: string }[];
}
export interface PromptPreview {
  base: string;
  sections: { path?: string; raw: string }[];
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
export const overrideCost = (chars: number, original: number) => ({ delta: toTokens(chars) - toTokens(original) });
export const exclusionKey = (value: Exclusion) => JSON.stringify([value.source, value.text, value.occurrence, value.count]);
// Requests add constrainedSampling and Codemode's own suffix (before Pi 1.9, a nested tool catalog)
// to the declaration a preset saved. Compare only the tool's name, description and parameters.
const codemodeHint = /\n\nCodemode: `tools\.[\w$]+\(args\)` resolves to [\s\S]*\.$/;
function declarationText(text: string) {
  try {
    const { name, description, parameters } = JSON.parse(text);
    let base = String(description ?? "").replace(codemodeHint, "");
    if (name === "codemode") base = base.replace(/\n\nNested tools:[\s\S]*$/, "");
    return JSON.stringify([name, base.trim(), parameters]);
  } catch { return text; }
}
/** Whether exclusions select the same content. Stored presets use exclusionKey, so equivalent entries stay valid. */
export const matchKey = (value: Exclusion) => exclusionKey(
  value.source.startsWith("tool:") ? { ...value, text: declarationText(value.text) } : value);
const toolExclusion = (tool: StartupTool): Exclusion =>
  ({ source: `tool:${tool.name}`, text: JSON.stringify(tool), occurrence: 0, count: 1 });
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
    const closes = openFence(lines[i], true);
    if (!closes) continue;
    // A deeply indented block ends with its indentation, even without a closer. It cannot hide later boundaries.
    const indented = (line: string) => column(/^[ \t]*/.exec(line)![0]) > 3;
    const nested = indented(lines[i]);
    let end = i + 1;
    let closed = nested;
    while (end < lines.length && !(nested && lines[end].trim() && !indented(lines[end]))) {
      if (closes(lines[end++])) { closed = true; break; }
    }
    ends.set(i, { end, closed });
    i = end - 1;
  }
  return ends;
}

const unsplitLabel = "Unsplit context (ambiguous source delimiters)";

/** Whether parsed nodes hold this file wrapper itself, or an unsplit prompt containing it, not a quote of it. */
export function holdsFile(nodes: Branch[], path: string, wrapper: string) {
  return nodes.some(node => node.source === "file:" + path ? node.raw === wrapper
    : node.source === "prompt" && node.label === unsplitLabel && node.raw.includes(wrapper));
}

/** Source-preserving reading tree. No YAML is ever converted back into instructions. */
export function textBranch(raw: string): Branch {
  const root = parseBranch(raw);
  assignExclusions([root]);
  return root;
}

function branch(raw: string, source: string, label: string, children: Branch[] = []): Branch {
  return { id: "", label, raw, source, exclusion: { source, text: raw, occurrence: 0, count: 1 }, children };
}

function parseBranch(raw: string, source = "prompt", label = "system", depth = 0): Branch {
  const lines = raw.match(/[^\n]*\n|[^\n]+$/g) ?? [];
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
        // A wrapper quoted in a message, file or unrelated section belongs to that source.
        const path = open[1] === "project_instructions" && (source === "prompt" || source === "section:project_context")
          ? /\bpath="([^"]+)"/.exec(line)?.[1] : undefined;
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
        child = parseBranch(body, childSource, name, depth + 1);
        child.raw = text;
        child.label = name;
      } else child = branch(text, childSource, name);
      children.push(child);
    }
    i = end;
  }
  if (ambiguous) label = unsplitLabel;
  // Only roots can fold an identical child. Nested bodies gain their wrapper
  // or heading above, so even a lone child needs its own selectable range.
  return depth === 0 && children.length === 1 && children[0].raw === raw && children[0].source === source
    ? { ...children[0], label }
    : branch(raw, source, label, children);
}

// Parsed children begin on a line boundary, never in the suffix of a heading.
function visitChildren(node: Branch, start: number, visit: (child: Branch, at: number) => void) {
  let cursor = 0;
  for (const child of node.children) {
    let at = node.raw.indexOf(child.raw, cursor);
    while (at > 0 && node.raw[at - 1] !== "\n") at = node.raw.indexOf(child.raw, at + 1);
    if (at < 0) continue;
    visit(child, start + at);
    cursor = at + child.raw.length;
  }
}

// Count raw matches across all boundaries of one source, never across the
// separators between them. A single boundary retains its saved keys.
function assignExclusions(roots: Branch[]) {
  const groups = new Map<string, Branch[]>();
  function collect(node: Branch, parent?: Branch) {
    if (node.source !== parent?.source) {
      const group = groups.get(node.source) ?? [];
      group.push(node);
      groups.set(node.source, group);
    }
    for (const child of node.children) collect(child, node);
  }
  for (const root of roots) collect(root);

  for (const [source, owners] of groups) {
    // Number shared lines consistently when distinct wrappers trade places.
    // Identical wrappers and existing message exclusions retain insertion order.
    if (source.startsWith("section:") || source.startsWith("file:")) {
      owners.sort((a, b) => a.raw < b.raw ? -1 : a.raw > b.raw ? 1 : 0);
    }
    function assign(node: Branch, owner: Branch, at: number) {
      let occurrence = 0, count = 0;
      for (const other of owners) {
        const found = positions(other.raw, node.raw);
        if (other === owner) occurrence = count + Math.max(0, found.indexOf(at));
        count += found.length;
      }
      node.exclusion = { source, text: node.raw, occurrence, count: Math.max(1, count) };
      node.id = hash(exclusionKey(node.exclusion));
      visitChildren(node, at, (child, next) => {
        if (child.source === source) assign(child, owner, next);
      });
    }
    for (const owner of owners) assign(owner, owner, 0);
  }
}

function promptParts(message: StartupMessage): string[] {
  const content = typeof message.content === "string" ? message.content : Array.isArray(message.content)
    ? message.content.filter((block) => block.type === "text").map((block) => block.text as string).join("\n") : "";
  const sections = Object.entries(message.sections ?? {}).filter((entry): entry is [string, string] => !!entry[1]);
  // Projection sees Pi's rendered base through cwd, with a separate custom
  // preamble. Keep that same grouping (including stock preamble line endings).
  const cwd = sections.findIndex(([name]) => name === "cwd");
  const start = sections[0]?.[0] === "preamble" && !message.sections?.tools ? 1 : 0;
  const parts = sections.map(([, text]) => text);
  if (cwd > start) parts.splice(start, cwd + 1 - start, parts.slice(start, cwd + 1).join("\n\n"));
  return content ? [content, ...parts] : parts;
}

function previewParts(preview: PromptPreview) {
  return [{ raw: preview.base, path: undefined }, ...preview.sections].filter(part => part.raw);
}

// A heading or malformed fence cannot consume the next known section.
// Plain (including forced) text stays whole.
function systemBranch(message: StartupMessage, preview?: PromptPreview) {
  const parts = preview ? previewParts(preview) : promptParts(message).map(raw => ({ raw, path: undefined }));
  const raw = parts.map(part => part.raw).join("\n\n");
  const root = parts.length > 1 ? branch(raw, "prompt", "system:") : parseBranch(raw, "prompt", "system:");
  if (parts.length > 1) {
    for (const part of parts) {
      // Keep a lone heading selectable, and ambiguous ranges unsplit.
      const parsed = parseBranch(part.raw, "prompt", "system:", 1);
      for (const child of parsed.children.length ? parsed.children : [parsed]) {
        if (part.path) child.previewPath = part.path;
        root.children.push(child);
      }
    }
  } else if (parts[0]?.path) {
    for (const child of root.children) child.previewPath = parts[0].path;
  }
  if (preview?.guidelines.size) {
    const rules = root.children.find(child => child.source === "section:rules");
    for (const rule of rules?.children ?? []) {
      const path = preview.guidelines.get(rule.raw.trimEnd());
      if (path) rule.previewPath = path;
    }
  }
  return root;
}

const conversation = ["user", "assistant", "toolResult", "compactionSummary", "branchSummary"];

// After compaction or a branch change, history can precede the first user message, or have none.
export function startupContent<T extends StartupMessage>(messages: T[]): T[] {
  const end = messages.findIndex(message => conversation.includes(message.role));
  return messages.slice(0, end < 0 ? undefined : end).filter(message => message.role === "system" || message.role === "custom");
}

function startupTrees(messages: StartupMessage[], preview?: PromptPreview, startup?: StartupMessage[]) {
  const roots: (Branch | undefined)[] = [];
  const shared: Branch[] = [];
  for (const [index, message] of messages.entries()) {
    if (message.role === "user") break;
    if (message.role !== "system" && message.role !== "custom") continue;
    if (message.role === "custom" && startup && !startup.some(initial => initial.role === "custom" &&
      initial.customType === message.customType && initial.timestamp === message.timestamp)) continue;
    const type = message.customType ?? "custom";
    const root = message.role === "system"
      ? systemBranch(message, index === 0 ? preview : undefined)
      : parseBranch(promptParts(message).join("\n\n"), `message:${type}`, `message: ${quote(type)}`);
    roots[index] = root;
    // Pi appends plain content, but a section patch replaces earlier guidance
    // by name, even when it precedes the first user message.
    if (index > 0 && message.role === "system" && message.sections && !message.content) assignExclusions([root]);
    else shared.push(root);
  }
  assignExclusions(shared);
  return roots;
}

export function branches(messages: StartupMessage[], override?: (tool: StartupTool) => StartupTool, preview?: PromptPreview): Branch[] {
  const result: Branch[] = [];
  const roots = startupTrees(messages, preview);
  for (const [index, root] of roots.entries()) {
    if (!root) continue;
    const message = messages[index];
    if (root.raw) result.push(root);
    for (const tool of message.toolsAdded ?? []) {
      const exclusion = toolExclusion(tool);
      const node: Branch = { id: hash(exclusionKey(exclusion)), label: `tool: ${quote(tool.name)}`, raw: exclusion.text, source: exclusion.source, exclusion, children: [] };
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
export function filterStartup<T extends StartupMessage>(messages: T[], disabled: Exclusion[], startup?: StartupMessage[], preview?: PromptPreview): T[] {
  if (!disabled.length) return messages;
  const keys = new Set(disabled.map(matchKey));
  const roots = startupTrees(messages, preview, startup);
  const declared = new Set<string>();
  const omitted = new Set<string>();
  return messages.flatMap((message, index) => {
    // Later system patches reapply exclusions independently of the startup prefix.
    let root = roots[index];
    if (!root) {
      if (message.role !== "system") return message;
      root = systemBranch(message);
      assignExclusions([root]);
    }
    const ranges: [number, number][] = [];
    function visit(node: Branch, start: number) {
      if (keys.has(exclusionKey(node.exclusion)) || emptyToolSummary(node, keys)) {
        ranges.push([start, start + node.raw.length]);
        return;
      }
      visitChildren(node, start, visit);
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
    if (typeof content === "string") content = index === 0 && preview
      ? previewParts(preview).map(part => filter(part.raw)).filter(Boolean).join("\n\n")
      : filter(content);
    else if (Array.isArray(content)) {
      const textBlocks = content.filter((block) => block.type === "text");
      if (textBlocks.map((block) => block.text).join("\n")) {
        let index = 0;
        content = content.map((block) => block.type === "text"
          ? { ...block, text: filter(block.text, ++index === textBlocks.length ? 2 : 1, true) } : block);
      }
    }
    if (message.role === "custom" && (content === "" || (Array.isArray(content) && content.every((block) => block.type === "text" && !block.text)))) return [];
    // Don't announce the removal of a tool whose only declarations were excluded.
    const toolsRemoved = message.toolsRemoved?.filter(tool => declared.delete(tool.name) || !omitted.has(tool.name));
    const toolsAdded = message.toolsAdded?.filter(tool => {
      const excluded = keys.has(matchKey(toolExclusion(tool)));
      (excluded ? omitted : declared).add(tool.name);
      return !excluded;
    });
    return { ...message,
      content,
      ...(message.sections ? { sections: Object.fromEntries(Object.entries(message.sections).map(([name, text]) =>
        [name, text === null ? null : filter(text)])) } : {}),
      ...(toolsAdded && { toolsAdded }),
      ...(toolsRemoved && { toolsRemoved }),
    };
  });
}
