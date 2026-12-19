import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadToggles } from "../src/toggle.ts";

test("a rejected top-level toggle leaves settings without an extensions key untouched", async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-context-toggle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const dir = join(agentDir, "extensions");
  mkdirSync(dir, { recursive: true });
  const path = join(agentDir, "settings.json");
  const before = '{"theme":"dark"}\n';
  writeFileSync(path, before);
  writeFileSync(join(dir, "a.ts"), "export default () => {};\n");
  const toggles = await loadToggles(root, agentDir);
  const target = toggles.resources.find(r => r.path === join(dir, "a.ts"))!;
  // A second resource appears while the menu is open, invalidating the trial.
  writeFileSync(join(dir, "b.ts"), "export default () => {};\n");
  await assert.rejects(toggles.set(target, false), /pi config/);
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(target.enabled, true);
});

test("The Pi package resolver disables and re-enables user extensions and package extensions in Pi settings", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-extension-manager-toggle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const local = join(root, "local.ts");
  const pkg = join(root, "pkg");
  mkdirSync(agentDir);
  mkdirSync(pkg);
  writeFileSync(local, "export default () => {};\n");
  writeFileSync(join(pkg, "index.ts"), "export default () => {};\n");
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "pkg", pi: { extensions: ["./index.ts"] } }));
  const settingsPath = join(agentDir, "settings.json");
  // A relative entry must survive as the discovery entry; `[]` cannot be narrowed to one sibling.
  const rel = join(agentDir, "rel.ts");
  const off = join(root, "off");
  mkdirSync(off);
  for (const file of [rel, join(off, "a.ts"), join(off, "b.ts")]) writeFileSync(file, "export default () => {};\n");
  writeFileSync(join(off, "package.json"), JSON.stringify({ name: "off", pi: { extensions: ["./a.ts", "./b.ts"] } }));
  writeFileSync(settingsPath, JSON.stringify({ theme: "dark", extensions: [local, "rel.ts"], packages: [pkg, { source: off, extensions: [] }] }));
  const saved = () => JSON.parse(readFileSync(settingsPath, "utf8"));
  const states = async () => Object.fromEntries((await loadToggles(root, agentDir)).resources.map((resource) => [resource.path, resource.enabled]));

  const toggles = await loadToggles(root, agentDir);
  const initial = { [local]: true, [rel]: true, [join(pkg, "index.ts")]: true, [join(off, "a.ts")]: false, [join(off, "b.ts")]: false };
  assert.deepEqual(await states(), initial);
  const before = saved();
  await assert.rejects(toggles.set(toggles.resources.find((resource) => resource.path === join(off, "a.ts"))!, true), /pi config/);
  assert.deepEqual(saved(), before);
  const on = toggles.resources.filter((resource) => resource.enabled);
  for (const resource of on) await toggles.set(resource, false);
  assert.deepEqual(await states(), Object.fromEntries(Object.keys(initial).map((path) => [path, false])));
  assert.equal(saved().theme, "dark");
  for (const resource of on) await toggles.set(resource, true);
  assert.deepEqual(await states(), initial);
});
