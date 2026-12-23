import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { globalExtensionPlan, hasExtensionUndo } from "../src/global-extensions.ts";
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

test("a global preset skips manual exclusions, projects and itself; fresh Pi loaders honor the filters and undo", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-global-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const agent = join(cwd, "agent");
  const pkg = join(cwd, "pkg");
  const dir = join(agent, "extensions");
  const project = join(cwd, ".pi", "extensions");
  for (const folder of [dir, pkg, project]) mkdirSync(folder, { recursive: true });
  const self = join(dir, "self.ts"), off = join(dir, "off.ts"), local = join(dir, "local.ts");
  const one = join(pkg, "one.ts"), two = join(pkg, "two.ts"), other = join(pkg, "other.ts");
  const untrusted = join(project, "untrusted.ts");
  for (const file of [self, local, off, one, two, other, untrusted]) writeFileSync(file, "export default () => {};");
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "pkg", pi: { extensions: ["one.ts", "two.ts", "other.ts"] } }));
  const path = join(agent, "settings.json");
  const initial = { theme: "dark", extensions: ["-extensions/off.ts", "+extensions/local.ts"], packages: [pkg] };
  writeFileSync(path, JSON.stringify(initial));
  const saved = () => JSON.parse(readFileSync(path, "utf8"));
  const plan = (paths?: string[]) => globalExtensionPlan(cwd, agent, new Set([self]), paths);
  async function loaded() {
    const settingsManager = SettingsManager.create(cwd, agent, { projectTrusted: false });
    const loader = new DefaultResourceLoader({ cwd, agentDir: agent, settingsManager });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    return loader.getExtensions().extensions.map(r => r.resolvedPath).sort();
  }
  assert.equal(await plan([off, untrusted, self]), undefined);
  const apply = await plan([local, off, one, two, self, untrusted, join(dir, "missing.ts")]);
  assert.deepEqual(apply!.paths.toSorted(), [one, two, local].sort());
  assert.deepEqual(saved(), initial);
  await apply!.save();
  assert.ok(hasExtensionUndo(cwd, agent));
  assert.deepEqual(await loaded(), [self, other].sort());
  assert.deepEqual(saved().extensions, [...initial.extensions, "-extensions/local.ts"]);
  await assert.rejects(plan([other]), /Restore previous/);
  const applied = saved();
  applied.theme = "light";
  applied.extensions.push("-extensions/new.ts");
  writeFileSync(path, JSON.stringify(applied));
  const restore = await plan();
  assert.deepEqual(restore!.paths.toSorted(), apply!.paths.toSorted());
  await restore!.save();
  assert.deepEqual(saved(), { theme: "light", extensions: [...initial.extensions, "-extensions/new.ts"], packages: [pkg] });
  assert.deepEqual(await loaded(), [local, self, one, two, other].sort());
  assert.equal(await plan(), undefined);
});

test("restore handles a manually re-enabled first exclusion in a multi-extension package", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-partial-restore-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const agent = join(cwd, "agent"), pkg = join(cwd, "pkg");
  mkdirSync(agent);
  mkdirSync(pkg);
  const path = join(agent, "settings.json");
  const files = ["one.ts", "two.ts", "other.ts"];
  for (const name of files) writeFileSync(join(pkg, name), "export default () => {};");
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "pkg", pi: { extensions: files } }));
  for (const source of [pkg, { source: pkg, skills: [] }]) {
    const initial = { packages: [source] };
    writeFileSync(path, JSON.stringify(initial));
    const apply = await globalExtensionPlan(cwd, agent, new Set(), files.slice(0, 2).map(name => join(pkg, name)));
    await apply!.save();
    const toggles = await loadToggles(cwd, agent);
    await toggles.set(toggles.resources.find(r => r.path === apply!.paths[0])!, true);
    const restore = await globalExtensionPlan(cwd, agent, new Set());
    assert.deepEqual(restore!.paths, [apply!.paths[1]]);
    await restore!.save();
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), initial);
  }
});

test("restore removes an emptied package filter after a pre-existing manual exclusion is lifted", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-package-restore-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const agent = join(cwd, "agent"), pkg = join(cwd, "pkg");
  mkdirSync(agent);
  mkdirSync(pkg);
  const files = ["one.ts", "two.ts", "three.ts"];
  for (const name of files) writeFileSync(join(pkg, name), "export default () => {};");
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "pkg", pi: { extensions: files } }));
  const path = join(agent, "settings.json");
  writeFileSync(path, JSON.stringify({ packages: [{ source: pkg, skills: [], extensions: ["-three.ts"] }] }));
  await (await globalExtensionPlan(cwd, agent, new Set(), [join(pkg, "one.ts")]))!.save();
  const toggles = await loadToggles(cwd, agent);
  await toggles.set(toggles.resources.find(r => r.path === join(pkg, "three.ts"))!, true);
  await (await globalExtensionPlan(cwd, agent, new Set()))!.save();
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { packages: [{ source: pkg, skills: [] }] });
  assert.deepEqual((await loadToggles(cwd, agent)).resources.filter(r => !r.enabled), []);
});

test("a global preview refuses settings and discovery races without a partial write", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-preview-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const agent = join(cwd, "agent");
  const dir = join(agent, "extensions");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "local.ts");
  writeFileSync(file, "export default () => {};");
  const path = join(agent, "settings.json");
  const plan = () => globalExtensionPlan(cwd, agent, new Set(), [file]);
  const first = await plan();
  assert.throws(() => readFileSync(path), /ENOENT/);
  const change = '{"theme":"light"}';
  writeFileSync(path, change);
  await assert.rejects(first!.save(), /settings changed/);
  const second = await plan();
  writeFileSync(join(dir, "new.ts"), "export default () => {};");
  await assert.rejects(second!.save(), /other resources/);
  assert.equal(readFileSync(path, "utf8"), change);
  for (const original of [change, ""]) {
    writeFileSync(path, original);
    await (await plan())!.save();
    await (await globalExtensionPlan(cwd, agent, new Set()))!.save();
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), original ? { theme: "light" } : {});
  }
});
