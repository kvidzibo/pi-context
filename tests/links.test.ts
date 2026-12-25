import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadBundles, portablePreset } from "../src/bundles.ts";
import { automation, customize, editedLink, overrideLabel, resolveLink, stored } from "../src/links.ts";
import { loadProfile } from "../src/profile.ts";
import { loadPreferences, savePreferences } from "../src/preferences.ts";

const minimal = () => loadBundles("/agent", [])[0].preset;

test("linked edits follow other bundle changes without freezing lists or losing negative overrides", () => {
  const base = minimal();
  base.models = ["old/model"];
  base.disabledExtensions = ["/agent/extensions/first.ts"];
  const draft = customize(base, "minimal", "Mine");
  assert.deepEqual(draft.models, []);
  draft.agents = "original";
  draft.rules = ["local.md"];
  delete draft.codemode;
  delete draft.descriptions;
  draft.disabledExtensions = ["/agent/extensions/local.ts"];
  const removed = draft.disabled.shift()!;
  draft.disabled.push({ ...removed, text: "local" });
  draft.bundledRules = draft.bundledRules!.filter(id => id !== "development/inspect-the-implementation" && id !== "git/merge-prs/approval");
  draft.bundledRules.push("git/merge-prs/never");
  const local = editedLink(draft, base);
  assert.equal(local.link.overrides.length, 9 + base.descriptions!.length);
  assert.doesNotMatch(JSON.stringify(local), /old\/model|automatic-push-and-pr|complete-substantial-tasks/);
  const update = structuredClone(base);
  update.disabledExtensions.push("/agent/extensions/new.ts");
  update.disabled.push({ ...removed, count: 2 });
  update.descriptions![0].text = "Updated";
  const added = { ...update.descriptions![0], source: "builtin:other" };
  update.descriptions!.push(added);
  update.codemode = { maxOutputTokens: 5000 };
  update.bundledRules = update.bundledRules!.filter(id => id !== "git/independent-review");
  update.bundledRules.push("security/protect-secrets");
  const { preset, pending } = resolveLink(local, update);
  assert.deepEqual(pending, []);
  assert.equal(preset.agents, "original");
  assert.deepEqual(preset.rules, ["local.md"]);
  assert.equal(preset.codemode, undefined);
  assert.deepEqual(preset.disabled, [...update.disabled.slice(1), { ...removed, text: "local" }]);
  assert.deepEqual(preset.descriptions, [added]);
  assert.deepEqual(preset.disabledExtensions.sort(), ["/agent/extensions/local.ts", "/agent/extensions/new.ts"]);
  for (const id of ["git/merge-prs/never", "security/protect-secrets", "verification/complete-substantial-tasks",
    "environment/isolated-ui-sessions"]) {
    assert.ok(preset.bundledRules!.includes(id));
  }
  for (const id of ["git/merge-prs/approval", "development/inspect-the-implementation", "git/independent-review",
    "development/inspect-the-existing-ui", "development/visual-drafts", "development/draft-from-scratch"]) {
    assert.ok(!preset.bundledRules!.includes(id));
  }
  assert.deepEqual(editedLink(preset, update), local);
  assert.ok(!("link" in portablePreset(preset, "/agent").preset));
});

test("linked launch tools follow the bundle until overridden or explicitly cleared", () => {
  const base = loadBundles("/agent", []).find(b => b.id === "manager")!.preset;
  const draft = customize(base, "manager", "Queue");
  assert.deepEqual(draft.launchTools, ["read", "bash"]);
  draft.launchTools = ["read"];
  const saved = editedLink(draft, base);
  assert.deepEqual(resolveLink(saved, base).preset.launchTools, ["read"]);
  delete draft.launchTools;
  assert.equal(resolveLink(editedLink(draft, base), base).preset.launchTools, undefined);
  draft.launchTools = base.launchTools;
  assert.deepEqual(editedLink(draft, base).link.overrides, []);
});

test("a linked allowlist resets atomically without losing dormant per-path edits", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-link-allow-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const base = minimal();
  base.launchExtensions = "providers";
  base.disabledExtensions = ["/one", "/two"];
  const draft = customize(base, "minimal", "Mine");
  draft.disabledExtensions = ["/two", "/local"];
  const deny = editedLink(draft, base);
  const copy = resolveLink(deny, base).preset;
  copy.disabledExtensions = [];
  copy.allowedExtensions = [];
  const saved = editedLink(copy, base);
  assert.deepEqual(saved.link.overrides, [...deny.link.overrides, { kind: "allowedExtensions", value: [] }]);
  assert.match(overrideLabel(saved.link.overrides.at(-1)!), /allowlist/i);
  await savePreferences(path, [], undefined, { previous: [], next: [saved] });
  assert.deepEqual((await loadPreferences(path)).presets, [saved]);
  base.disabledExtensions.push("/new");
  const active = resolveLink(saved, base).preset;
  assert.deepEqual(active.disabledExtensions, []);
  assert.equal(active.launchExtensions, "providers");
  assert.deepEqual(active.allowedExtensions, [] as string[]);
  active.allowedExtensions!.push("builtin:llama.cpp", "/local");
  const changed = editedLink(active, base);
  assert.deepEqual(resolveLink(changed, base).preset.allowedExtensions, active.allowedExtensions);
  changed.link.overrides.pop();
  const reset = resolveLink(changed, base).preset;
  assert.equal(reset.allowedExtensions, undefined);
  assert.deepEqual(reset.disabledExtensions, ["/two", "/new", "/local"]);
});

test("linked empty and absent allowlists override an inherited list independently of its contents", () => {
  const base = { ...minimal(), disabledExtensions: [], allowedExtensions: ["builtin:codemode"] };
  const draft = customize(base, "minimal", "Mine");
  draft.allowedExtensions = [];
  const empty = editedLink(draft, base);
  base.allowedExtensions = ["/new"];
  const active = resolveLink(empty, base).preset;
  assert.deepEqual(active.allowedExtensions, [] as string[]);
  delete active.allowedExtensions;
  active.disabledExtensions = ["/local"];
  const legacy = editedLink(active, base);
  assert.equal(resolveLink(legacy, base).preset.allowedExtensions, undefined);
  assert.deepEqual(resolveLink(legacy, base).preset.disabledExtensions, ["/local"]);
  legacy.link.overrides = legacy.link.overrides.filter(o => o.kind !== "allowedExtensions");
  assert.deepEqual(resolveLink(legacy, base).preset.allowedExtensions, ["/new"]);
  assert.deepEqual(resolveLink(legacy, base).preset.disabledExtensions, []);
});

test("matching upstream changes cannot silently unpin local edits on a later save", () => {
  const base = minimal();
  const draft = customize(base, "minimal", "Mine");
  draft.codemode = { maxOutputTokens: 5000 };
  const saved = editedLink(draft, base);
  const same = { ...base, codemode: draft.codemode };
  const { preset } = resolveLink(saved, same);
  preset.agents = "original";
  const next = editedLink(preset, same);
  const updated = resolveLink(next, base).preset;
  assert.equal(updated.codemode?.maxOutputTokens, 5000);
  updated.codemode = base.codemode;
  assert.deepEqual(editedLink(updated, base).link.overrides, [{ kind: "agents", value: "original" }]);
});

test("non-automatic variants need no consent and do not authorize a later switch to automation", () => {
  const base = minimal();
  const manual = { ...base, bundledRules: [
    "git/automatic-local-merge/approval", "git/automatic-push-and-pr/approval", "git/versioning/approval",
  ] };
  assert.deepEqual(automation(manual), []);
  const local = editedLink(customize(manual, "minimal", "Mine"), manual);
  assert.deepEqual(resolveLink(local, base).pending, automation(base));
  const draft = customize(base, "minimal", "Mine");
  draft.bundledRules = manual.bundledRules;
  const saved = editedLink(draft, base);
  assert.deepEqual(saved.link.approved, []);
  const { preset, pending } = resolveLink(saved, base);
  assert.deepEqual(pending, []);
  assert.deepEqual(preset.bundledRules!.filter(id => manual.bundledRules.includes(id)), manual.bundledRules);
  saved.link.overrides = [];
  assert.deepEqual(resolveLink(saved, base).pending, automation(base));
});

test("Manager holds back automatic PR merging without consent", () => {
  const base = loadBundles("/agent", []).find(b => b.id === "manager")!.preset;
  assert.deepEqual(automation(base).map(a => a.id), ["git/merge-prs"]);
  const local = editedLink(customize(base, "manager", "Queue"), base);
  local.link.approved = [];
  const { preset, pending } = resolveLink(local, base);
  assert.deepEqual(pending, automation(base));
  assert.ok(!preset.bundledRules!.includes("git/merge-prs/automatic"));
  assert.ok(preset.bundledRules!.includes("git/no-direct-push"));
});

test("new automation stays pending across unrelated edits; other new rules are inherited", () => {
  const base = minimal();
  const before = { ...base, bundledRules: ["git/versioning"] };
  const local = editedLink(customize(before, "minimal", "Mine"), before);
  const { preset, pending } = resolveLink(local, base);
  assert.deepEqual(pending.map(a => a.id), ["git/automatic-local-merge", "git/automatic-push-and-pr"]);
  assert.ok(preset.bundledRules!.includes("git/versioning"));
  assert.ok(preset.bundledRules!.includes("git/independent-review"));
  assert.ok(!preset.bundledRules!.includes("git/automatic-push-and-pr"));
  preset.agents = "original";
  assert.deepEqual(resolveLink(editedLink(preset, base), base).pending, pending);
});

test("new or changed bundled global profiles require consent, including when restored", async () => {
  const base = minimal();
  const local = editedLink(customize(base, "minimal", "Mine"), base);
  const update = { ...base, agents: "example:astra" };
  const { preset, pending } = resolveLink(local, update);
  assert.equal(preset.agents, "off");
  assert.equal((await loadProfile("/agent", undefined, true, preset)).replacement, undefined);
  assert.equal(pending.length, 1);
  assert.match(pending[0].text, /Global AGENTS.md.*automatic Git push/);
  assert.deepEqual(resolveLink(editedLink(preset, update), update).pending, pending);
  local.link.approved.push(pending[0].fingerprint);
  const approved = resolveLink(local, update).preset;
  assert.match((await loadProfile("/agent", undefined, true, approved)).replacement!.content, /push the feature branch/);
  approved.agents = "original";
  const overridden = editedLink(approved, update);
  assert.deepEqual(resolveLink(overridden, update).pending, []);
  overridden.link.overrides = [];
  assert.deepEqual(resolveLink(overridden, update).pending, pending);
  assert.equal(resolveLink(local, { ...update, agents: "example:delegation" }).preset.agents, "off");
});

test("restored bundle docs use the portable package root and still match exactly", () => {
  const base = minimal();
  const draft = customize(base, "minimal", "Mine");
  const docs = draft.disabled.find(d => d.text.startsWith("- Additional docs:"))!;
  draft.disabled = draft.disabled.filter(d => d !== docs);
  const local = editedLink(draft, base);
  assert.deepEqual(local.link.overrides, [{ kind: "exclusion", value: false,
    entry: { ...docs, text: "- Additional docs: ${PI_PACKAGE}/docs\n" } }]);
  const { preset } = resolveLink(local, base);
  assert.deepEqual(preset.disabled, draft.disabled);
  preset.disabled.push(docs);
  assert.deepEqual(editedLink(preset, base).link.overrides, []);
  const changed = { ...docs, text: docs.text.replace("Additional", "Extra") };
  assert.deepEqual(resolveLink(local, { ...base, disabled: [changed] }).preset.disabled, [changed]);
});

test("literal and portable overrides that coincide at one install root remain independently stored", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-coincident-docs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const base = minimal();
  const draft = customize(base, "minimal", "Mine");
  const docs = draft.disabled.find(d => d.text.startsWith("- Additional docs:"))!;
  draft.disabled = draft.disabled.filter(d => d !== docs);
  const local = editedLink(draft, base);
  // A literal exclusion saved before the bundle added the portable docs line.
  local.link.overrides.unshift({ kind: "exclusion", entry: docs, value: true });
  const independent = { ...base, name: "Independent" };
  const next = [local, independent];
  await savePreferences(path, [], undefined, { previous: [], next });
  assert.deepEqual((await loadPreferences(path)).presets, next);
  const { preset } = resolveLink(local, base);
  assert.deepEqual(preset.disabled, draft.disabled);
  preset.agents = "original";
  assert.deepEqual(editedLink(preset, base).link.overrides.slice(0, 2), local.link.overrides);
  preset.disabled.push(docs);
  assert.deepEqual(editedLink(preset, base).link.overrides, [{ kind: "agents", value: "original" }]);
});

test("link storage enforces assignment and override validation, preserves editor writes and rejects concurrent updates", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-link-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "context-settings.json");
  const local = stored(customize(minimal(), "minimal", "Mine"));
  local.models = ["test/model"];
  const change = { previous: [], next: [local] };
  for (const overrides of [[{ kind: "allowedExtensions", value: ["builtin:/private"] }],
    [{ kind: "extension", path: "relative", value: true }], [{ kind: "codemode", value: -1 }],
    [{ kind: "agents", value: "../private.md" }], [{ kind: "rule", id: "git/versioning", value: "git/automatic-local-merge" }],
    [{ kind: "agents", value: "off" }, { kind: "agents", value: "original" }]]) {
    const next = [{ ...local, link: { ...local.link!, overrides } }];
    await assert.rejects(savePreferences(path, [], undefined, { previous: [], next: next as typeof change.next }), /Invalid preset/);
  }
  await assert.rejects(savePreferences(path, [], undefined, { ...change, next: [local, { ...local, name: "Other" }] }), /Invalid preset/);
  await savePreferences(path, [], undefined, change);
  await savePreferences(path, [], "vim");
  assert.deepEqual((await loadPreferences(path)).presets, [local]);
  await assert.rejects(savePreferences(path, [], undefined, change), /another session/);
});
