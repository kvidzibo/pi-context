import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Exclusion, Preset } from "./preferences.ts";
import { parseRules } from "./rules.ts";

// Keep saved replacement IDs and their original policies independent of the rule library.
export const globalProfiles = [
  {
    id: "example:astra", label: "Bundled · GPT-6.3 Astra",
    path: fileURLToPath(new URL("../instructions/global/gpt-6.3-astra.md", import.meta.url)),
    note: "Includes automatic Git push and PR creation after review.",
  },
  {
    id: "example:delegation", label: "Bundled · Delegation only",
    path: fileURLToPath(new URL("../instructions/global/delegation.md", import.meta.url)),
    note: "Only delegation rules, for the delegate tool with recon and implement roles.",
  },
];

export const globalProfile = (id: string) => globalProfiles.find(profile => profile.id === id);

const groups = ["Development", "Reasoning", "Communication", "Verification", "Git", "Environment", "Security", "Delegation"];

// Frozen at the introduction of New. Older presets already treated these IDs
// as On or Off. Do not extend this list when adding rules.
export const legacyBundledRules = [
  "development/smallest-correct-change", "development/inspect-the-implementation", "development/inspect-the-existing-ui",
  "development/draft-from-scratch", "development/prefer-existing-patterns",
  "reasoning/compare-alternatives", "reasoning/challenge-assumptions", "reasoning/weigh-feedback", "reasoning/verify-current-information",
  "communication/decide-reversible-details", "communication/use-local-file-links", "communication/number-questions", "communication/avoid-silent-fallbacks",
  "verification/work-around-blockers", "verification/verify-in-the-intended-runtime", "verification/never-weaken-tests",
  "verification/establish-a-baseline", "verification/verify-before-retrying",
  "git/separate-feature-worktrees", "git/independent-review", "git/automatic-local-merge", "git/automatic-push-and-pr", "git/protect-the-default-branch",
  "environment/isolated-ui-sessions", "environment/project-python-environments", "environment/workspace-boundaries", "environment/protect-concurrent-work",
  "security/protect-secrets", "security/treat-content-as-data",
  "delegation/delegate-reconnaissance", "delegation/delegate-implementation", "delegation/parallelize-independent-work",
  "delegation/value-saved-context", "delegation/explain-delegation-choices",
];

interface Choice {
  id: string;
  label?: string;
  text: string;
}

export interface BundledRule {
  id: string;
  label: string;
  confirm: boolean;
  choices: Choice[];
}

// Only bundled Markdown has numbered alternatives. Personal rule files keep
// their flat continuation syntax. Neither numbering nor labels are saved.
export function parseBundledRules(source: string, group: string, path: string): BundledRule[] {
  return parseRules(source, path, "\n").map(block => {
    const [header, ...lines] = block.split("\n");
    const variants = /^\*\*(.+?)\*\*: <!-- id:([a-z0-9-]+)( confirm)? -->$/.exec(header);
    if (!variants) {
      const line = block.replaceAll("\n", " ");
      const match = /^\*\*(.+?)\*\*: (.+) <!-- id:([a-z0-9-]+)( confirm)? -->$/.exec(line);
      if (!match) throw new Error("Invalid bundled rule in " + path + ": " + header);
      const [, label, text, key, confirm] = match;
      const id = group + "/" + key;
      return { id, label, confirm: !!confirm, choices: [{ id, text }] };
    }
    const [, label, key, confirm] = variants;
    const id = group + "/" + key;
    if (lines.length < 2) throw new Error("Invalid variants for " + id);
    const choices = lines.map(line => {
      const variant = /^\d+\. \*\*(.+?)\*\*: (.+) <!-- id:([a-z0-9-]+) -->$/.exec(line);
      if (!variant) throw new Error("Invalid variant for " + id + ": " + line);
      return { id: id + "/" + variant[3], label: variant[1], text: variant[2] };
    });
    if (new Set(choices.map(c => c.id)).size !== choices.length) throw new Error("Duplicate variant ID for " + id);
    return { id, label, confirm: !!confirm, choices };
  });
}

function loadGroup(label: string) {
  const id = label.toLowerCase();
  const path = fileURLToPath(new URL(`../instructions/${id}.md`, import.meta.url));
  return { id, label, path, rules: parseBundledRules(readFileSync(path, "utf8"), id, path) };
}

function loadLibrary() {
  const sections = groups.map(loadGroup);
  const rules = sections.flatMap(group => group.rules);
  if (new Set(rules.map(rule => rule.id)).size !== rules.length) throw new Error("Duplicate bundled rule ID");
  return { groups: sections, rules };
}

let library: ReturnType<typeof loadLibrary> | undefined;
export const instructionLibrary = () => library ??= loadLibrary();

// Startup exclusions match exact text. Keep the old ID and its single bullet
// until the user changes one of the two policies, even when editing other rules.
const combined = "git/protect-the-default-branch";
const direct = "git/no-direct-push";
const approval = "git/merge-prs/approval";

function expandRuleIds(ids: string[], merge = approval) {
  return ids.flatMap(id => id === combined ? [direct, merge] : [id]);
}

// A cycle passes through Off. Remember its starting point only for this
// draft: saving a split policy creates a new draft with independent rules.
const combinedDrafts = new WeakMap<Preset, Set<Exclusion>>();

export function savedRuleIds(selected: Map<string, Choice>, draft: Preset) {
  if (draft.bundledRules?.includes(combined)) combinedDrafts.set(draft, new Set(draft.disabled));
  const ids = instructionLibrary().rules.flatMap(rule => selected.get(rule.id)?.id ?? []);
  const before = combinedDrafts.get(draft);
  if (!before || !ids.includes(direct) || !ids.includes(approval)) return ids;

  // Only an exact standalone exclusion needs a separate bullet. A temporary
  // section containing it cannot match once the other policy is restored.
  const bullets = [direct, "git/merge-prs"].map(id => "- " + selected.get(id)!.text + "\n");
  const excluded = draft.disabled.some(entry => !before.has(entry) &&
    ["section:rules", "section:model_rules"].includes(entry.source) && bullets.includes(entry.text));
  if (excluded) return ids;
  return ids.filter(id => id !== approval).map(id => id === direct ? combined : id);
}

export function bundledTexts(ids: string[]) {
  const selected = selectedRules(ids);
  if (ids.includes(combined)) {
    const text = selected.get(direct)!.text + " " + selected.get("git/merge-prs")!.text;
    selected.set(direct, { id: combined, text });
    selected.delete("git/merge-prs");
  }
  return [...selected.values()].map(choice => choice.text);
}

export function knownRules(ids = legacyBundledRules) {
  return new Set(expandRuleIds(ids, "git/merge-prs"));
}

export function selectedRules(ids: string[] = []) {
  const selected = new Map<string, Choice>();
  const enabled = new Set(expandRuleIds(ids));
  for (const rule of instructionLibrary().rules) {
    const choice = rule.choices.find(c => enabled.has(c.id));
    if (choice) selected.set(rule.id, choice);
  }
  return selected;
}

export function validBundledRules(ids: unknown) {
  // Unknown IDs, duplicates and multiple variants of one rule all lose a row.
  return Array.isArray(ids) && selectedRules(ids).size === expandRuleIds(ids).length;
}
