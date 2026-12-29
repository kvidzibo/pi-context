import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { bundledProfileText, globalProfile, instructionLibrary, savedRuleIds, selectedRules } from "./instructions.ts";
import type { LinkedPreset, Override, Preset, StoredPreset } from "./preferences.ts";
import { exclusionKey } from "./startup.ts";
import { expandDocs, portableDocs } from "./package-path.ts";

export function linkedSettings({ name, models, knownBundledRules, link }: Preset): LinkedPreset {
  if (!link) throw new Error("Not a linked preset");
  return { name, models, link, ...(knownBundledRules && { knownBundledRules }) };
}

export function stored(p: Preset): StoredPreset {
  return p.link ? linkedSettings(p) : p;
}

// Only restorations refer to portable bundle entries. Local exclusions are
// literal snapshots, including any placeholder-like text they might contain.
function exclusion(o: Extract<Override, { kind: "exclusion" }>) {
  return !o.value && o.entry.source === "section:docs" ? { ...o.entry, text: expandDocs(o.entry.text) } : o.entry;
}

// Storage identity must never depend on the active Pi installation. A literal
// exclusion and a portable restoration can coincide under just one install root.
export function storedOverrideKey(o: Override) {
  if (o.kind === "exclusion" && !o.value && o.entry.source === "section:docs") {
    return "restore:" + exclusionKey(o.entry);
  }
  return overrideKey(o);
}

function overrideKey(o: Override) {
  switch (o.kind) {
    case "rule": return "rule:" + o.id;
    case "extension": return "extension:" + o.path;
    case "exclusion": return "exclusion:" + exclusionKey(exclusion(o));
    case "description": return "description:" + JSON.stringify([o.name, o.source]);
    default: return o.kind;
  }
}

export function settings(p: Preset) {
  const entries = new Map<string, Override>();
  const add = (o: Override) => entries.set(overrideKey(o), o);
  add({ kind: "agents", value: p.agents });
  add({ kind: "rules", value: p.rules });
  add({ kind: "codemode", value: p.codemode?.maxOutputTokens ?? null });
  add({ kind: "compactParameters", value: p.compactParameters === true });
  add({ kind: "compactAt", value: p.compactAt ?? null });
  const selected = selectedRules(p.bundledRules);
  for (const { id } of instructionLibrary().rules) add({ kind: "rule", id, value: selected.get(id)?.id ?? null });
  add({ kind: "launchTools", value: p.launchTools?.slice() ?? null });
  add({ kind: "allowedExtensions", value: p.allowedExtensions?.slice() ?? null });
  for (const path of p.disabledExtensions) add({ kind: "extension", path, value: true });
  for (const entry of p.disabled) add({ kind: "exclusion", entry, value: true });
  for (const { name, source, text } of p.descriptions ?? []) add({ kind: "description", name, source, value: text });
  return entries;
}

// Consent is tied to both the variant and the actual instructions shown to the user.
export function automation(p: Preset) {
  const selected = selectedRules(p.bundledRules);
  const hash = (...values: string[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
  const actions = instructionLibrary().rules.flatMap(rule => {
    const choice = selected.get(rule.id);
    if (!choice?.confirm) return [];
    return [{ id: rule.id, text: choice.text, fingerprint: hash(choice.id, choice.text) }];
  });
  const profile = globalProfile(p.agents);
  if (profile) actions.push({ id: "agents", text: `Global AGENTS.md → ${profile.label}: ${profile.note}`,
    fingerprint: hash(profile.id, profile.note, bundledProfileText(profile.path)) });
  return actions;
}

/** Keep the automation confirmed for a new copy or already in use by a legacy assignment. */
export function customize(base: Preset, bundle: string, name: string): Preset {
  return { ...structuredClone(base), name, models: [],
    link: { bundle, approved: automation(base).map(a => a.fingerprint), overrides: [] } };
}

export function resolveLink(local: LinkedPreset, base: Preset) {
  const result = applyOverrides(local, base);
  if (result.preset.allowedExtensions !== undefined) result.preset.disabledExtensions = [];
  return result;
}

// Keep per-path overrides dormant while an allowlist is active.
function applyOverrides(local: LinkedPreset, base: Preset) {
  const p: Preset = { ...structuredClone(base), name: local.name, models: local.models, link: local.link };
  if (local.knownBundledRules) p.knownBundledRules = local.knownBundledRules;
  const selected = selectedRules(base.bundledRules);
  for (const o of local.link.overrides) {
    switch (o.kind) {
      case "agents": p.agents = o.value; break;
      case "rules": p.rules = o.value; break;
      case "codemode":
        if (o.value === null) delete p.codemode; else p.codemode = { maxOutputTokens: o.value };
        break;
      case "compactParameters":
        if (o.value) p.compactParameters = true; else delete p.compactParameters;
        break;
      case "compactAt":
        if (o.value === null) delete p.compactAt; else p.compactAt = o.value;
        break;
      case "rule": {
        const choice = o.value && selectedRules([o.value]).get(o.id);
        if (choice) selected.set(o.id, choice); else selected.delete(o.id);
        break;
      }
      case "launchTools":
        if (o.value === null) delete p.launchTools; else p.launchTools = [...o.value];
        break;
      case "allowedExtensions":
        if (o.value === null) delete p.allowedExtensions; else p.allowedExtensions = [...o.value];
        break;
      case "extension":
        p.disabledExtensions = p.disabledExtensions.filter(path => path !== o.path);
        if (o.value) p.disabledExtensions.push(o.path);
        break;
      case "exclusion": {
        const match = exclusionKey(exclusion(o));
        p.disabled = p.disabled.filter(e => exclusionKey(e) !== match);
        if (o.value) p.disabled.push(o.entry);
        break;
      }
      case "description":
        p.descriptions = (p.descriptions ?? []).filter(d => d.name !== o.name || d.source !== o.source);
        if (o.value !== null) p.descriptions.push({ name: o.name, source: o.source, text: o.value });
        break;
    }
  }
  p.bundledRules = savedRuleIds(selected, p);
  const pending = automation(p).filter(a => !local.link.approved.includes(a.fingerprint));
  for (const a of pending) {
    if (a.id === "agents") p.agents = "off";
    else selected.delete(a.id);
  }
  if (pending.length) p.bundledRules = savedRuleIds(selected, p);
  return { preset: p, pending };
}

// Compare the draft to its previous resolution, not just to today's bundle. An
// upstream change that happens to match an override must not erase that override.
export function editedLink(draft: Preset, base: Preset): LinkedPreset {
  const local = linkedSettings(draft);
  // Compare deny entries only in denylist mode, including when switching back.
  const previous = applyOverrides(local, base).preset;
  if (draft.allowedExtensions !== undefined) previous.disabledExtensions = [];
  const before = settings(previous);
  const inherited = settings(base), after = settings(draft);
  const changed = new Set<string>();
  const additions: Override[] = [];
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const next = after.get(id);
    if (isDeepStrictEqual(next, before.get(id))) continue;
    changed.add(id);
    if (isDeepStrictEqual(next, inherited.get(id))) continue;
    if (next) additions.push(next);
    else {
      const old = before.get(id)!;
      if (old.kind === "description") additions.push({ ...old, value: null });
      if (old.kind === "extension") additions.push({ ...old, value: false });
      if (old.kind === "exclusion") {
        const entry = old.entry;
        additions.push({ kind: "exclusion", value: false, entry: entry.source === "section:docs"
          ? { ...entry, text: portableDocs(entry.text) } : entry });
      }
    }
  }
  // Preserve even temporarily overlapping entries until that setting is edited.
  const overrides = local.link.overrides.filter(o => !changed.has(overrideKey(o))).concat(additions);
  // Enabling a rule or bundled profile in Instructions already requires confirmation.
  return { ...local, link: { bundle: local.link.bundle, approved: automation(draft).map(a => a.fingerprint),
    overrides } };
}

export function overrideLabel(o: Override) {
  switch (o.kind) {
    case "agents": return "Global AGENTS.md";
    case "rules": return "Additional rule files";
    case "codemode": return "Codemode output limit";
    case "compactParameters": return "Compact tool parameters";
    case "compactAt": return "Compact at";
    case "rule": return "Rule · " + (instructionLibrary().rules.find(r => r.id === o.id)?.label ?? o.id);
    case "launchTools": return "Launch tools";
    case "allowedExtensions": return "Extension allowlist";
    case "extension": return "Extension · " + o.path;
    case "exclusion": return `Startup · ${o.entry.source} · ${o.entry.text.trim().split("\n")[0]}`;
    case "description": return `Description · ${o.name} · ${o.source}`;
  }
}
