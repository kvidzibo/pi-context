import { isAbsolute } from "node:path";
import type { ExtensionAPI, SourceInfo } from "@earendil-works/pi-coding-agent";
import type { Branch } from "./startup.ts";
import { launchToolNames } from "./preferences.ts";

export function coreTool(name: string, source: SourceInfo) {
  return source.path === "builtin:" + name && launchToolNames.includes(name);
}

export interface Owner { id: string; name: string; path: string }
interface Contribution { owner: Owner; label: string }
type Kind = "messages" | "sections" | "rules";
export type Sources = Record<Kind, Map<string, Contribution | undefined>> & { paths: Map<string, Owner | undefined> };
export const reserved = new Set(["preamble", "tools", "rules", "docs", "addendum", "project_context", "skills", "model", "cwd", "model_rules"]);

const label = (value: unknown): value is string => typeof value === "string" && value.length <= 80 &&
  !!value.trim() && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value);

// Query on demand: activation order doesn't matter, and a CLI rule can change
// between runs. No prompt, task data or callbacks to read the session are sent.
export function contextSources(events: ExtensionAPI["events"]) {
  const sources: Sources = { messages: new Map(), sections: new Map(), rules: new Map(), paths: new Map() };
  const ids = new Set<string>();
  const ambiguous = new Set<string>();
  const replies: unknown[] = [];
  events.emit("context:sources-v1", { reply(value: unknown) { replies.push(value); } });
  for (const value of replies) {
    if (!value || typeof value !== "object") continue;
    const entry = value as Record<string, unknown>;
    const { id, name, path } = entry;
    if (!label(id) || !/^[\w.-]+$/.test(id) || !label(name) || typeof path !== "string" || !isAbsolute(path)) continue;
    if (ids.has(id)) ambiguous.add(id);
    ids.add(id);
    const owner = { id, name, path };
    sources.paths.set(path, sources.paths.has(path) ? undefined : owner);
    for (const kind of ["messages", "sections", "rules"] as const) {
      const map = entry[kind];
      if (!map || typeof map !== "object" || Array.isArray(map)) continue;
      const claims = sources[kind];
      for (const [key, title] of Object.entries(map)) {
        if (!key || /[\r\n]/.test(key) || !label(title) || (kind === "sections" && reserved.has(key))) continue;
        // Ambiguity stays unattributed, independent of registration order.
        claims.set(key, claims.has(key) ? undefined : { owner, label: title });
      }
    }
  }
  if (ambiguous.size) {
    for (const [path, owner] of sources.paths) if (owner && ambiguous.has(owner.id)) sources.paths.delete(path);
    for (const map of [sources.messages, sources.sections, sources.rules]) {
      for (const [key, claim] of map) if (claim && ambiguous.has(claim.owner.id)) map.delete(key);
    }
  }
  return sources;
}

export function ruleSource(sources: Sources, line: string) {
  return line.startsWith("- ") ? sources.rules.get(line.slice(2).trimEnd()) : undefined;
}

// Only direct children of the prompt and its rules are eligible. Never scan
// user text, custom message bodies or nested project files for matching tags.
export function startupSources(roots: Branch[], sources?: Sources) {
  const result = new Map<Branch, Contribution>();
  if (!sources) return result;
  function match(node: Branch, claim?: Contribution) {
    if (claim && (!node.previewPath || node.previewPath === claim.owner.path)) result.set(node, claim);
  }
  for (const root of roots) {
    if (root.source.startsWith("message:")) match(root, sources.messages.get(root.source.slice(8)));
    if (root.source !== "prompt") continue;
    for (const section of root.children) {
      if (section.source === "section:rules") {
        for (const rule of section.children) match(rule, ruleSource(sources, rule.raw));
      } else if (section.source.startsWith("section:")) match(section, sources.sections.get(section.source.slice(8)));
    }
  }
  return result;
}
