import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultFolder, loadFolders, resolveRulesDir, saveFolder } from "../src/config.ts";
import { listRules, matches, parseRules, patternOf, rulesFor } from "../src/rules.ts";

const temp = (t: { after(fn: () => void): void }) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-model-rules-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("patterns match the model ID, or provider/id when they contain a slash", () => {
  const fable = { provider: "anthropic", id: "claude-fable-5-2" };
  const routed = { provider: "openrouter", id: "anthropic/claude-fable-5-2" };
  assert.equal(matches(patternOf("claude-*.md"), fable), true);
  assert.equal(matches(patternOf("claude-*.md"), routed), false);
  assert.equal(matches(patternOf("claude-fable-5-2.md"), fable), true);
  assert.equal(matches(patternOf("claude-fable-5.md"), fable), false);
  assert.equal(matches(patternOf("gpt-5.2.md"), { provider: "openai", id: "gpt-5x2" }), false);
  assert.equal(matches(patternOf("anthropic__claude-*.md"), fable), true);
  assert.equal(matches(patternOf("anthropic__claude-*.md"), routed), false);
  assert.equal(matches(patternOf("openrouter__anthropic__claude-*.md"), routed), true);
  assert.equal(matches(patternOf("*.md"), routed), true);
  assert.equal(matches("a*a", { provider: "p", id: "a" }), false);
  assert.equal(matches("c*-f*-2", fable), true);
  assert.equal(matches("c*-x*-2", fable), false);
  assert.equal(matches("*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b", { provider: "p", id: "a".repeat(5000) }), false);
});

test("each bullet is one rule; continuation lines are joined and other text is rejected", () => {
  assert.deepEqual(parseRules("- one\n  wrapped\r\n\n* two\n\t- nested\n", "a.md"), ["one wrapped", "two - nested"]);
  for (const end of ["\n", "\r\n"]) assert.deepEqual(parseRules(`-${end}- ${end}- kept${end}`, "a.md"), ["kept"]);
  assert.deepEqual(parseRules("\uFEFF- one\n-\n  two\n", "a.md"), ["one", "two"]);
  assert.throws(() => parseRules("---\r\n", "a.md"), /a\.md:1:/);
  assert.throws(() => parseRules("- one\n# Heading\n", "a.md"), /a\.md:2: expected a "- " rule/);
  assert.throws(() => parseRules("  orphan\n", "a.md"), /a\.md:1:/);
});

test("matching files are joined least specific first; empty and non-rule files are skipped", async (t) => {
  const dir = temp(t);
  writeFileSync(join(dir, "claude-fable-*.md"), "- fable\n");
  writeFileSync(join(dir, "*.md"), "\n- all\n");
  writeFileSync(join(dir, "anthropic__claude-*.md"), "- anthropic");
  writeFileSync(join(dir, "claude-*.md"), "- \n");
  writeFileSync(join(dir, "gpt-*.md"), "gpt");
  writeFileSync(join(dir, "notes.txt"), "ignored");
  assert.deepEqual((await listRules(dir)).map((rule) => rule.file),
    ["*.md", "gpt-*.md", "claude-*.md", "claude-fable-*.md", "anthropic__claude-*.md"]);
  assert.deepEqual(await rulesFor(dir, { provider: "anthropic", id: "claude-fable-5-2" }, await listRules(dir)), [
    { file: "*.md", rules: ["all"] }, { file: "claude-fable-*.md", rules: ["fable"] },
    { file: "anthropic__claude-*.md", rules: ["anthropic"] },
  ]);
  assert.deepEqual(await listRules(join(dir, "missing"), true), []);
  await assert.rejects(listRules(join(dir, "missing")), /ENOENT/);
});

test("an exact model ID outranks a broader provider wildcard; only regular files are rules", async (t) => {
  const dir = temp(t);
  writeFileSync(join(dir, "gpt-5.md"), "- exact");
  writeFileSync(join(dir, "*__gpt-5*.md"), "- broad");
  mkdirSync(join(dir, "gpt-*.md"));
  symlinkSync(join(dir, "gpt-*.md"), join(dir, "gpt-5*.md"));
  symlinkSync(join(dir, "gpt-5.md"), join(dir, "gpt-*5.md"));
  symlinkSync(join(dir, "gone.md"), join(dir, "*.md"));
  assert.deepEqual(await rulesFor(dir, { provider: "openai", id: "gpt-5" }, await listRules(dir)), [
    { file: "*__gpt-5*.md", rules: ["broad"] }, { file: "gpt-*5.md", rules: ["exact"] }, { file: "gpt-5.md", rules: ["exact"] },
  ]);
});

test("rules folder setting persists, resets, and rejects relative paths", async (t) => {
  const agentDir = temp(t);
  assert.deepEqual(await loadFolders(agentDir), {});
  assert.equal(defaultFolder(agentDir, "rulesDir"), join(agentDir, "model-rules"));
  assert.equal(resolveRulesDir("rules"), undefined);
  assert.equal(resolveRulesDir("~/rules", "/home/me"), "/home/me/rules");
  await saveFolder(agentDir, {}, "rulesDir", "/srv/rules");
  assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "pi-model-rules.json"), "utf8")), { rulesDir: "/srv/rules" });
  assert.deepEqual(await loadFolders(agentDir), { rulesDir: "/srv/rules" });
  // A second session still holds the folders from before the first save.
  await saveFolder(agentDir, {}, "agentsDir", "/srv/agents");
  assert.deepEqual(await loadFolders(agentDir), { rulesDir: "/srv/rules", agentsDir: "/srv/agents" });
  const both = await loadFolders(agentDir);
  await saveFolder(agentDir, both, "rulesDir", undefined);
  await assert.rejects(saveFolder(agentDir, both, "rulesDir", "/srv/other"), /changed in another session/);
  assert.deepEqual(await loadFolders(agentDir), { agentsDir: "/srv/agents" });
  await saveFolder(agentDir, both, "agentsDir", undefined);
  assert.deepEqual(await loadFolders(agentDir), {});
  writeFileSync(join(agentDir, "pi-model-rules.json"), '{"rulesDir": "relative"}');
  await assert.rejects(loadFolders(agentDir), /Invalid config/);
  await assert.rejects(saveFolder(agentDir, both, "agentsDir", "/new"), /changed in another session/);
  for (const broken of ['{"rulesDir": "relative"}', "broken", "{}"]) {
    writeFileSync(join(agentDir, "pi-model-rules.json"), broken);
    await saveFolder(agentDir, {}, "rulesDir", "/fixed");
    await saveFolder(agentDir, {}, "agentsDir", "/agents");
    assert.deepEqual(await loadFolders(agentDir), { rulesDir: "/fixed", agentsDir: "/agents" });
  }
  writeFileSync(join(agentDir, "pi-model-rules.json.lock"), "");
  await assert.rejects(saveFolder(agentDir, await loadFolders(agentDir), "rulesDir", "/x"), /busy/);
});
