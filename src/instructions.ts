import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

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
  return source.trim().split(/\r?\n(?=[-*] )/).map(block => {
    const [header, ...lines] = block.trimEnd().split(/\r?\n/);
    const match = /^[-*] \*\*(.+?)\*\*:(?: (.+))? <!-- id:([a-z0-9-]+)( confirm)? -->$/.exec(header);
    if (!match) throw new Error("Invalid bundled rule in " + path + ": " + header);
    const [, label, text, key, confirm] = match;
    const id = group + "/" + key;
    if (text ? lines.length > 0 : lines.length < 2) throw new Error("Invalid variants for " + id);
    const choices: Choice[] = text ? [{ id, text }] : lines.map(line => {
      const variant = /^\s+\d+\. \*\*(.+?)\*\*: (.+) <!-- id:([a-z0-9-]+) -->$/.exec(line);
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

// Older presets combined both policies under one ID. Resolve it without
// rewriting settings; editing the rules saves the two independent choices.
function expandRuleIds(ids: string[], merge = "git/merge-prs/approval") {
  return ids.flatMap(id => id === "git/protect-the-default-branch" ? ["git/no-direct-push", merge] : [id]);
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
