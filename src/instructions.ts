import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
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

// Only shipped files are read. Keep IDs independent of display labels and
// bullet positions, and keep metadata out of the injected text.
function loadGroup(label: string) {
  const id = label.toLowerCase();
  const path = fileURLToPath(new URL(`../instructions/${id}.md`, import.meta.url));
  const rules = parseRules(readFileSync(path, "utf8"), path).map(line => {
    const match = /^\*\*(.+?)\*\*: (.+) <!-- id:([a-z0-9-]+)( confirm)? -->$/.exec(line);
    if (!match) throw new Error(`Invalid bundled rule in ${path}: ${line}`);
    const [, name, text, key, confirm] = match;
    return { id: id + "/" + key, label: name, text, confirm: !!confirm };
  });
  return { id, label, path, rules };
}

function loadLibrary() {
  const sections = groups.map(loadGroup);
  const rules = sections.flatMap(group => group.rules);
  if (new Set(rules.map(rule => rule.id)).size !== rules.length) throw new Error("Duplicate bundled rule ID");
  return { groups: sections, rules };
}

let library: ReturnType<typeof loadLibrary> | undefined;
export const instructionLibrary = () => library ??= loadLibrary();

export function validBundledRules(ids: unknown) {
  return Array.isArray(ids) && new Set(ids).size === ids.length &&
    ids.every(id => instructionLibrary().rules.some(rule => rule.id === id));
}
