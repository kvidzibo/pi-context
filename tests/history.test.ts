import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contextHistory as history, contextParts, type Origin } from "../src/history.ts";

type Messages = Parameters<typeof contextParts>[0];
const system = (sections: Record<string, string | null>, tools: string[] = []) => ({
  role: "system", content: "", sections, timestamp: 1,
  toolsAdded: tools.map(name => ({ name, description: "Run " + name, parameters: { type: "object" } })),
}) as unknown as Messages[number];

const contextHistory = (agentDir: string) => {
  const record = history(agentDir);
  return (messages: Messages, origin: Origin) => record(messages, origin, { files: [] });
};

async function setup(t: test.TestContext) {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-history-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const directory = join(agentDir, "context-log");
  const origin = { model: "test/a", preset: "Lean", mode: "tui", session: "one", cwd: "/work/a" };
  const files = async () => (await readdir(directory, { recursive: true })).filter(name => name.includes(".")).sort();
  // Ordered by model, then by change.
  const log = async () => (await Promise.all((await files()).map(async name => JSON.parse(await readFile(join(directory, name), "utf8")))))
    .sort((a, b) => a.model < b.model ? -1 : a.model > b.model ? 1 : 0);
  return { agentDir, directory, origin, files, log };
}

test("logs changes and reverts across sessions, and patches within one", async t => {
  const { agentDir, directory, origin, files, log } = await setup(t);
  const a = system({ rules: "- Keep\n- Old" }, ["bash"]);
  const b = system({ rules: "- Keep\n- New" }, ["bash"]);
  const first = contextHistory(agentDir);
  await first([a], origin);
  await first([a], origin);
  await contextHistory(agentDir)([a], { ...origin, session: "two", cwd: "/work/b" });
  assert.equal((await log()).length, 1);
  await contextHistory(agentDir)([b], { ...origin, session: "three" });
  await first([a], origin);
  assert.equal((await log()).length, 2, "an unchanged older session does not log a revert");
  await contextHistory(agentDir)([a], { ...origin, session: "four" });
  const session = contextHistory(agentDir);
  await session([a], { ...origin, session: "five" });
  await session([a, system({ rules: null, extra: "Hi" }, ["read"])], { ...origin, session: "five" });
  await session([a], { ...origin, model: "test/b", session: "five" });
  const entries = await log();
  assert.deepEqual(entries.map(e => [e.event, e.session, e.model]), [
    ["first", "one", "test/a"], ["changed", "three", "test/a"], ["changed", "four", "test/a"],
    ["changed", "five", "test/a"], ["first", "five", "test/b"]]);
  assert.deepEqual(entries[1].changes, [{ part: "rules", added: ["- New"], removed: ["- Old"] }]);
  assert.deepEqual(entries[3].changes.map((c: { part: string }) => c.part), ["rules", "extra", "tool:read"]);
  assert.deepEqual(entries[1].context.rules, "- Keep\n- New");
  assert.equal((await stat(join(directory, (await files())[0]))).mode & 0o777, 0o600);
});

test("ignores text that varies by project or launch, but keeps global instructions", async t => {
  const { agentDir } = await setup(t);
  const file = (path: string, text: string) => `<project_instructions path="${path}">\n${text}\n</project_instructions>\n`;
  const globalText = `Global\n${file("/work/a/AGENTS.md", "Example")}After example`;
  const parts = (cwd: string, id: string, seconds: number, extra = "") => contextParts([system({
    cwd: `<cwd>\n${cwd}\n</cwd>`, rules: `Run ${tmpdir()}/pi-child-${id}/cli. ${seconds}s left.`,
    project_context: `<project_context>\n${extra}${file(cwd + "/AGENTS.md", cwd + "\n</project_instructions>\nwork tail")}</project_context>`,
  })], agentDir, { files: [
    { path: join(agentDir, "AGENTS.md"), content: globalText }, { path: cwd + "/AGENTS.md", content: "" }] })!;
  assert.deepEqual(parts("/work/a", "aB3dE6", 600), parts("/work/b", "Zz9yX8", 599));
  assert.deepEqual(Object.keys(parts("/work/a", "aB3dE6", 600)), ["rules"]);
  const shared = parts("/work/a", "aB3dE6", 600, file(join(agentDir, "AGENTS.md"), globalText)).project_context;
  assert.match(shared, /Global[\s\S]*Example[\s\S]*After example/);
  assert.doesNotMatch(shared, /work tail/);
});

test("parallel sessions log one change once", async t => {
  const { agentDir, origin, files } = await setup(t);
  for (const rules of ["One", "Two"]) {
    await Promise.all(Array.from({ length: 8 }, (_, i) =>
      contextHistory(agentDir)([system({ rules })], { ...origin, session: String(i) })));
  }
  assert.deepEqual((await files()).map(name => name.split(/[\\/]/)[1]), ["000001.json", "000002.json"], "no temporary files remain");
});

test("retries after a failure and records removal of the last part", async t => {
  const { agentDir, directory, origin, log } = await setup(t);
  const record = contextHistory(agentDir);
  const rules = system({ rules: "Only" });
  await writeFile(directory, "blocked");
  await assert.rejects(record([rules], origin));
  await rm(directory);
  await record([rules], origin);
  await record([rules, system({ rules: null })], origin);
  await record([rules], origin);
  assert.deepEqual((await log()).map(e => [e.event, e.changes]), [
    ["first", [{ part: "rules", added: ["Only"], removed: [] }]],
    ["changed", [{ part: "rules", added: [], removed: ["Only"] }]],
    ["changed", [{ part: "rules", added: ["Only"], removed: [] }]]]);
});

test("an empty baseline counts as first, and unusual section names are kept", async t => {
  const { agentDir, origin, log } = await setup(t);
  await contextHistory(agentDir)([system({ rules: "" })], origin);
  await contextHistory(agentDir)([system({ constructor: "One", ["__proto__"]: "Two" })], origin);
  assert.deepEqual((await log()).map(e => [e.event, e.changes]), [["first", []], ["changed", [
    { part: "constructor", added: ["One"], removed: [] }, { part: "__proto__", added: ["Two"], removed: [] }]]]);
});
