import { basename, dirname } from "node:path";
import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import type { Exclusion, Preset } from "./preferences.ts";
import { tokens, type Item, type Panel } from "./preview.ts";
import { coreTool, startupSources, type Owner, type Sources } from "./sources.ts";
import { emptyToolSummary, flatten, matchKey, overrideCost, type Branch } from "./startup.ts";

interface Declaration {
  name: string;
  description?: string;
  parameters?: { required?: string[]; properties?: Record<string, { type?: string; description?: string }> };
}
/** What a tool tells the model, without its JSON. */
function describe(raw: string, brief = false) {
  const { name, description = "", parameters }: Declaration = JSON.parse(raw);
  // "e.g. foo" does not end a sentence.
  if (brief) return name + "\n" + description.trim().split(/(?<=[.!?])\s+(?=\p{Lu})|\n/u)[0];
  const list = Object.entries(parameters?.properties ?? {}).map(([key, p]) =>
    `· ${key}${parameters?.required?.includes(key) ? "" : " (optional)"}${p.description || p.type ? ": " + (p.description || p.type) : ""}`);
  return [description, list.length && "Parameters\n" + list.join("\n")].filter(Boolean).join("\n\n");
}

export function extensionName(path: string) {
  const file = basename(path);
  if (!/^index\.[cm]?[jt]s$/.test(file)) return file.replace(/\.[cm]?[jt]s$/, "");
  const parent = dirname(path);
  return basename(parent) === "src" ? basename(dirname(parent)) : basename(parent);
}

function title(node: Branch): string {
  if (node.previewPath) return extensionName(node.previewPath) + " · " +
    (node.source === "section:rules" ? node.raw.trim().slice(2) : node.label.replace(/:$/, ""));
  const quoted = /^(text|heading|file|tool|message): (".*")$/.exec(node.label);
  if (quoted) {
    const text: string = JSON.parse(quoted[2]);
    if (quoted[1] === "file") return basename(dirname(text)) + "/" + basename(text);
    if (node.source === "prompt" && text.startsWith("You are a coding assistant running inside pi,")) return "Preamble";
    return quoted[1] === "message" ? "Message · " + text : text;
  }
  const names: Record<string, string> = {
    "system:": "System instructions", "code: |": "Code block", "project_context:": "Project instructions",
    "docs:": "Documentation", "model:": "Model", "cwd:": "Working directory", "skills:": "Skills", "model_rules:": "Additional rules", "rules:": "Rules", "tools:": "Tool descriptions",
  };
  return names[node.label] ?? node.label.replace(/:$/, "");
}

// Presets can hold several saved forms of one tool declaration. Restore them all.
function restoreMatches(disabled: Exclusion[], value: Exclusion) {
  const kept = disabled.filter(entry => matchKey(entry) !== matchKey(value));
  return disabled.splice(0, disabled.length, ...kept).length > kept.length;
}

// Exact exclusions stop matching when their source changes. Pair each one with
// the branch it used to cover, but only where identity is certain: a tool, or a
// whole section or file that occurs once. Anything inside them can be unrelated.
function changedExclusions(roots: Branch[], disabled: Exclusion[], ignored: (key: string) => boolean) {
  const nodes = flatten(roots);
  const live = new Set(nodes.map(node => matchKey(node.exclusion)));
  const identity = ({ source, text, count }: Exclusion) => {
    if (source.startsWith("tool:")) return source;
    const name = source.startsWith("section:") ? source.slice(8) : source.startsWith("file:") ? "project_instructions" : undefined;
    return name && count === 1 && [" ", ">"].some(end => text.startsWith("<" + name + end)) ? source : undefined;
  };
  const changed = new Map<Branch, Exclusion[]>();
  for (const entry of disabled) {
    const key = matchKey(entry);
    const id = identity(entry);
    if (!id || live.has(key) || ignored(key)) continue;
    const [node, ...others] = nodes.filter(node => identity(node.exclusion) === id);
    if (node && !others.length) changed.set(node, [...changed.get(node) ?? [], entry]);
  }
  return changed;
}

// Costs are computed on the same matches as filtering. A parent includes
// its children plus its own wrapper; a disabled subtree is subtracted only once.
export function startupPanel(roots: Branch[], tools: ToolInfo[], disabled: Exclusion[] | undefined, expanded: Set<string>,
  save: (changed: boolean) => void, captured: boolean, replacement?: { original: string; path: string }, preset?: Preset, sources?: Sources,
  shipped?: Set<string>): Panel {
  // Bundled presets deliberately list text for other models and tool sets.
  // A deliberate restore is remembered with the draft's folds, never by deleting
  // the older exclusion: it may belong to another project or tool provider.
  const restored = (key: string) => "restored:" + key;
  const owners = startupSources(roots, sources);
  const contributions = new Map<Owner, Item[]>();
  function collect(owner: Owner, item: Item) {
    const entries = contributions.get(owner) ?? [];
    entries.push(item);
    contributions.set(owner, entries);
  }
  const off = new Set(disabled?.map(matchKey));
  const changed = changedExclusions(roots, disabled ?? [], key => !!shipped?.has(key) || expanded.has(restored(key)));
  const sentAgain: { label: string; chars: number }[] = [];
  // Rows moved to their extension still return with the text around them.
  const moved = new Map<Item, number>();
  function restore(disabled: Exclusion[], node: Branch) {
    if (!restoreMatches(disabled, node.exclusion)) return false;
    for (const entry of changed.get(node) ?? []) expanded.add(restored(matchKey(entry)));
    return true;
  }
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  function visit(node: Branch, inherited = false): Item {
    const key = matchKey(node.exclusion);
    const excluded = inherited || off.has(key);
    const before = sentAgain.length;
    const children = node.children.map(child => visit(child, excluded));
    // Editing text changes its parents' IDs, which would fold them and hide the marked row.
    if (sentAgain.length > before) expanded.add(node.id);
    const mixed = children.some(child => child.state !== "on");
    // Keep rows editable even when their empty wrapper costs nothing.
    const chars = excluded || emptyToolSummary(node, off) ? 0 :
      (node.override?.chars ?? node.raw.length) - children.reduce((n, child, i) =>
        n + child.raw.length - (owners.has(node.children[i]) ? 0 : child.chars!), 0);
    // Move the rows, not the underlying branches. Original parent exclusions
    // still apply, and the full original remains available in the reader.
    const visible = children.filter((_, i) => !owners.has(node.children[i]));
    const item: Item = {
      id: node.id, label: title(node), source: node.source, raw: node.raw, chars, children: visible, inherited,
      state: excluded ? "off" : mixed ? "mixed" : "on", spaceLabel: excluded ? "restore" : "exclude",
      savedChars: excluded ? node.override?.chars ?? node.raw.length : undefined,
    };
    moved.set(item, children.reduce((sum, child, i) =>
      sum + moved.get(child)! + (owners.has(node.children[i]) ? child.chars! : 0), 0));
    // Excluding every child by hand also covers the changed text.
    if (!excluded && changed.has(node) && !(children.length && children.every(child => child.state === "off"))) {
      item.changed = true;
      item.spaceLabel = "exclude again";
      // A parent's cost already includes its children.
      sentAgain.splice(before, sentAgain.length, { label: item.label, chars: chars + moved.get(item)! });
    }
    if (replacement && node.source === "file:" + replacement.original) {
      item.source = "file:" + replacement.path;
      if (node.label.startsWith("file:")) item.label = "Global " + basename(replacement.original) + " → " + basename(replacement.path);
    }
    if (disabled && !inherited) item.space = () => {
      if (!restore(disabled, node)) disabled.push(node.exclusion);
      save(true);
    };
    const claim = owners.get(node);
    if (claim) {
      item.label = claim.label;
      collect(claim.owner, item);
    }
    return item;
  }

  // Group only for presentation. Never invent synthetic exclusions or modify
  // declaration text to attach owner metadata.
  const items: Item[] = [];
  const groups = new Map<string, Item[]>();
  const declarations = new Map<Item, Branch>();
  for (const root of roots) {
    const item = visit(root);
    if (owners.has(root)) continue;
    const isTool = root.source.startsWith("tool:");
    if (isTool) item.preview = describe(root.raw);
    const tool = isTool ? byName.get(root.source.slice(5)) : undefined;
    if (!tool) { items.push(item); continue; }
    const source = tool.sourceInfo;
    const group = coreTool(tool.name, source) ? "builtin:" : source.path;
    item.source = source.path;
    if (preset && item.state !== "off") {
      item.description = { preset, tool };
      if (root.override) {
        item.override = overrideCost(root.override.chars, root.raw.length);
        item.preview = "Override · " + tokens(root.raw.length) + " → " + tokens(root.override.chars) + " tokens\n\n" + root.override.description;
        if (root.override.parameters) item.preview += "\n\nCompact parameters\n" + JSON.stringify(root.override.parameters, null, 2);
        item.hint = "Tool override. v reads the original.";
      }
    }
    declarations.set(item, root);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(item);
  }
  for (const [path, children] of groups) {
    const core = path === "builtin:";
    const included = children.filter(child => child.state !== "off");
    const excluded = !included.length;
    const chars = included.reduce((sum, child) => sum + child.chars!, 0);
    const overrides = included.filter(child => child.override);
    // Compare the same included tools, rounding only after grouping.
    const originalChars = included.reduce((sum, child) => sum + child.raw.length, 0);
    const owner = !core && sources?.paths.get(path);
    const group: Item = {
      id: "tools:" + path, label: core ? "Core tools" : owner ? "Tool declarations" : extensionName(path),
      source: core ? "Built-in Pi tool declarations" : path,
      raw: children.map(child => child.raw).join("\n"), children,
      chars, state: excluded ? "off" : included.length < children.length ? "mixed" : "on",
      override: overrides.length ? overrideCost(chars, originalChars) : undefined,
      preview: overrides.length ? overrides.map(child => child.label + " · " + child.preview).join("\n\n")
        : children.map(child => describe(child.raw, true)).join("\n\n"),
      savedChars: excluded ? children.reduce((sum, child) => sum + child.savedChars!, 0) : undefined,
      hint: overrides.length ? "Tool overrides. Expand to inspect tools. v reads the originals." : undefined,
      spaceLabel: excluded ? "restore tools" : "exclude tools",
      space: disabled && (() => {
        for (const child of children) {
          const node = declarations.get(child)!;
          if (excluded) restore(disabled, node);
          else if (!off.has(matchKey(node.exclusion))) disabled.push(node.exclusion);
        }
        save(true);
      }),
    };
    if (owner) collect(owner, group);
    else items.push(group);
  }
  for (const [owner, children] of contributions) {
    const chars = children.reduce((sum, child) => sum + child.chars!, 0);
    const excluded = children.every(child => child.state === "off");
    items.push({
      id: "extension:" + owner.id, label: owner.name, source: owner.path, children, chars,
      raw: children.map(child => child.raw).join("\n\n"),
      state: excluded ? "off" : children.every(child => child.state === "on") ? "on" : "mixed",
      savedChars: excluded ? children.reduce((sum, child) => sum + child.savedChars!, 0) : undefined,
    });
  }
  if (items.length) items[0].section = [captured ? "Captured snapshot" : "Provisional startup", "≈ Tokens"];
  const remaining = items.reduce((sum, item) => sum + item.chars!, 0);
  const many = sentAgain.length > 1;
  return {
    title: captured ? "Captured snapshot" : "Default  ·  Read-only baseline",
    summary: "≈ " + tokens(remaining) + " tokens",
    warning: sentAgain.length ? `${many ? sentAgain.length + " exclusions no longer apply" : "Exclusion no longer applies"}: ` +
      `${sentAgain.map(item => item.label).join(", ")} changed, ≈ ${tokens(sentAgain.reduce((sum, item) => sum + item.chars, 0))} tokens sent again` : undefined,
    startupChars: remaining,
    items, expanded, onExpand: () => save(false),
  };
}
