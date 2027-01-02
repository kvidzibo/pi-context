import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Preset } from "./preferences.ts";
import { exclusionKey } from "./startup.ts";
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

// Like the rule library, use one snapshot per extension load. Never inject
// different instructions from those fingerprinted for a linked preset.
export function bundledProfileText(path: string) {
  const { profileTexts } = instructionLibrary();
  if (!profileTexts.has(path)) profileTexts.set(path, readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  return profileTexts.get(path)!;
}

const groups = ["Development", "Reasoning", "Communication", "Verification", "Git", "Environment", "Security", "Delegation", "Worker", "Reviewer"];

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
  confirm: boolean;
}

export interface BundledRule {
  id: string;
  label: string;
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
      return { id, label, choices: [{ id, text, confirm: !!confirm }] };
    }
    const [, label, key, confirm] = variants;
    const id = group + "/" + key;
    if (lines.length < 2) throw new Error("Invalid variants for " + id);
    const choices = lines.map(line => {
      const variant = /^\d+\. \*\*(.+?)\*\*: (.+) <!-- id:(@rule|[a-z0-9-]+)( confirm)? -->$/.exec(line);
      if (!variant) throw new Error("Invalid variant for " + id + ": " + line);
      // @rule keeps a former toggle's stored ID and linked consent fingerprint.
      const [, label, text, key, choiceConfirm] = variant;
      return { id: key === "@rule" ? id : id + "/" + key, label, text, confirm: !!(confirm || choiceConfirm) };
    });
    if (new Set(choices.map(c => c.id)).size !== choices.length) throw new Error("Duplicate variant ID for " + id);
    return { id, label, choices };
  });
}

/** Returns undefined for a deleted file if `skipDeleted` is set. Any other failure still throws. */
function readBundled(path: string, skipDeleted: boolean) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (skipDeleted && (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

function loadGroup(label: string, skipDeleted: boolean) {
  const id = label.toLowerCase();
  const path = fileURLToPath(new URL(`../instructions/${id}.md`, import.meta.url));
  const source = readBundled(path, skipDeleted);
  return { id, label, path, deleted: source === undefined, rules: source === undefined ? [] : parseBundledRules(source, id, path) };
}

/** Purposes by bundle ID, in menu order. Keep them short: they get their own column in Presets. */
export const bundlePurposes: Record<string, string> = {
  minimal: "Coding and auto PRs",
  worker: "Delegated coding",
  reviewer: "Code reviews",
  "light-worker": "Research and tests",
};
export const bundleIds = Object.keys(bundlePurposes);

/** Removed bundles. Copies linked to one become independent, keeping only their overrides and these limits. */
export const retiredBundles: Record<string, Partial<Preset>> = {
  manager: { agents: "off", launchTools: ["read", "bash"] },
};

// A package update can add a rule and enable it in a preset. Snapshot both
// together, even if a local preset needs the rule library before the catalog.
function loadPresetSources(skipDeleted: boolean) {
  try {
    return { files: bundleIds.flatMap(id => {
      const json = readBundled(fileURLToPath(new URL(`../presets/${id}.json`, import.meta.url)), skipDeleted);
      return json === undefined ? [] : [{ id, json }];
    }) };
  } catch (error) {
    // Missing bundles must not prevent local presets from using the rules.
    return { error };
  }
}

function loadLibrary(skipDeleted = false) {
  const sections = groups.map(label => loadGroup(label, skipDeleted));
  const rules = sections.flatMap(group => group.rules);
  if (new Set(rules.map(rule => rule.id)).size !== rules.length) throw new Error("Duplicate bundled rule ID");
  return { groups: sections, rules, presets: loadPresetSources(skipDeleted), profileTexts: new Map<string, string>() };
}

type Library = ReturnType<typeof loadLibrary>;
let library: Library | undefined;
const launching = new AsyncLocalStorage<Library>();
export const instructionLibrary = () => launching.getStore() ?? (library ??= loadLibrary());

/** Whether a saved rule or variant ID belongs to a rule file that an update deleted. */
export const inDeletedFile = (id: string) => instructionLibrary().groups.some(group => group.deleted && id.startsWith(group.id + "/"));

// A child loads the files on disk, which can be newer than this session's
// snapshot. Plan its launch from those without changing the session's own rules.
// An update can delete a file this session still lists. Skip it here, so only
// presets that need it fail. The catalog reports those.
export async function withCurrentLibrary<T, R>(read: () => Promise<T>, use: (value: T) => R | Promise<R>): Promise<R> {
  let current: Library;
  let value: T;
  try {
    current = loadLibrary(true);
    value = await launching.run(current, read);
  } catch (error) {
    // An unrelated failure, such as invalid settings, also fails with this
    // session's snapshot. Otherwise the new files need newer code than it has loaded.
    await read();
    throw new Error("Pi Context was updated; ask the user to run /reload in this session, then retry. " + error, { cause: error });
  }
  return launching.run(current, () => use(value));
}

// Startup exclusions match exact text. Keep the old ID and its single bullet
// until the user changes one of the two policies, even when editing other rules.
const combined = "git/protect-the-default-branch";
const direct = "git/no-direct-push";
const approval = "git/merge-prs/approval";

function expandRuleIds(ids: string[], merge = approval) {
  return ids.flatMap(id => id === combined ? [direct, merge] : [id]);
}

// Keep a legacy exclusion's original representation across a round trip in
// this draft. Temporary exclusions must not decide how other rules render.
const legacyExclusions = new WeakMap<Preset, Set<string>>();

export function savedRuleIds(selected: Map<string, Choice>, draft: Preset) {
  const legacy = draft.bundledRules?.includes(combined);
  if (legacy) legacyExclusions.set(draft, new Set(draft.disabled.map(exclusionKey)));
  const ids = instructionLibrary().rules.flatMap(rule => selected.get(rule.id)?.id ?? []);
  if (!ids.includes(direct) || !ids.includes(approval)) return ids;
  const before = legacyExclusions.get(draft);
  const original = "- " + combinedText(selected);
  if (legacy || draft.disabled.some(entry => before?.has(exclusionKey(entry)) &&
      ["prompt", "section:rules", "section:model_rules"].includes(entry.source) && entry.text.split("\n").includes(original))) {
    return ids.filter(id => id !== approval).map(id => id === direct ? combined : id);
  }
  return ids;
}

function combinedText(selected: Map<string, Choice>) {
  return selected.get(direct)!.text + " " + selected.get("git/merge-prs")!.text;
}

export function bundledChoices(ids: string[]) {
  const selected = selectedRules(ids);
  if (ids.includes(combined)) {
    selected.set(direct, { id: combined, text: combinedText(selected), confirm: false });
    selected.delete("git/merge-prs");
  }
  return [...selected.values()];
}

export function bundledTexts(ids: string[]) {
  return bundledChoices(ids).map(choice => choice.text);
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

// Older independent presets can still list each retired rule once. They render no text.
const retiredRules = ["communication/suggest-pinote-follow-ups", "environment/android-resource-management",
  ...["coordinate-only", "create-requested-tasks", "queue", "prioritize", "dispatch", "recovery", "worker-replies",
    "human-input", "validate-delivery", "human-sign-off", "updates"].map(key => "manager/" + key)];

export function validBundledRules(ids: unknown) {
  if (!Array.isArray(ids)) return false;
  const retired = retiredRules.filter(id => ids.includes(id)).length;
  return selectedRules(ids).size + retired === expandRuleIds(ids).length;
}
