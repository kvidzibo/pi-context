import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contextHistory as history, contextParts, logChange, type Origin } from "../src/history.ts";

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
  const log = async () => (await readFile(join(directory, "changes.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  return { agentDir, directory, origin, log };
}

test("logs changes and reverts across sessions, and patches within one", async t => {
  const { agentDir, directory, origin, log } = await setup(t);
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
  assert.equal((await stat(join(directory, "changes.jsonl"))).mode & 0o777, 0o600);
});

test("ignores text that varies by project or launch, but keeps global instructions", async t => {
  const { agentDir } = await setup(t);
  const file = (path: string, text: string) => `<project_instructions path="${path}">\n${text}\n</project_instructions>\n`;
  const parts = (cwd: string, id: string, seconds: number, extra = "") => contextParts([system({
    cwd: `<cwd>\n${cwd}\n</cwd>`, rules: `Run ${tmpdir()}/pi-child-${id}/cli. ${seconds}s left.`,
    project_context: `<project_context>\n${extra}${file(cwd + "/AGENTS.md", cwd + "\n</project_instructions>\nwork tail")}</project_context>`,
  })], agentDir, { files: [join(agentDir, "AGENTS.md"), cwd + "/AGENTS.md"] })!;
  assert.deepEqual(parts("/work/a", "aB3dE6", 600), parts("/work/b", "Zz9yX8", 599));
  assert.deepEqual(Object.keys(parts("/work/a", "aB3dE6", 600)), ["rules"]);
  const shared = parts("/work/a", "aB3dE6", 600, file(join(agentDir, "AGENTS.md"), `Global\n${file("/example.md", "Example")}After example`)).project_context;
  assert.match(shared, /Global[\s\S]*Example[\s\S]*After example/);
  assert.doesNotMatch(shared, /work/);
});

test("parallel sessions log one change once", async t => {
  const { agentDir, directory, origin, log } = await setup(t);
  // A crashed owner's lock is recovered by exactly one of them.
  await mkdir(directory);
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  await writeFile(join(directory, "lock"), `${dead}-crashed`);
  await writeFile(join(directory, `lock.${dead}-crashed.claim`), String(dead));
  await Promise.all(Array.from({ length: 8 }, (_, i) =>
    contextHistory(agentDir)([system({ rules: "Same" })], { ...origin, session: String(i) })));
  assert.equal((await log()).length, 1);
  assert.equal((await readdir(directory)).length, 2, "no locks or temporary files remain");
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

test("an empty baseline counts as first, and a failed save leaves the log intact", async t => {
  const { agentDir, directory, origin, log } = await setup(t);
  await contextHistory(agentDir)([system({ rules: "" })], origin);
  await contextHistory(agentDir)([system({ constructor: "Unusual name" })], origin);
  const expected = [["first", []], ["changed", [{ part: "constructor", added: ["Unusual name"], removed: [] }]]];
  assert.deepEqual((await log()).map(e => [e.event, e.changes]), expected);

  // Saving the new snapshot fails before anything is appended.
  const unsaved = Object.defineProperty({ rules: "C" }, "toJSON", { value() { throw new Error("Disk full"); } });
  await assert.rejects(logChange(directory, origin, unsaved), /Disk full/);
  assert.equal((await log()).length, 2);
  assert.deepEqual((await readdir(directory)).filter(name => /tmp|lock/.test(name)), []);
});
