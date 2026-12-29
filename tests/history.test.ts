import test from "node:test";
import assert from "node:assert/strict";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { branches, filterStartup, flatten, type StartupMessage } from "../src/startup.ts";
import { contextHistory as history, contextParts, HISTORY_LIMIT, logChange, type Origin } from "../src/history.ts";
import { logDirectory } from "../src/log-files.ts";

type Messages = Parameters<typeof contextParts>[0];
const system = (sections: Record<string, string | null>, tools: string[] = []) => ({
  role: "system", content: "", sections, timestamp: 1,
  toolsAdded: tools.map(name => ({ name, description: "Run " + name, parameters: { type: "object" } })),
}) as unknown as Messages[number];

const contextHistory = (agentDir: string) => {
  const record = history(agentDir);
  return (messages: Messages, origin: Origin) => record(messages, origin, { files: [], filter: messages => messages });
};

async function setup(t: test.TestContext) {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-history-"));
  const saved = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(agentDir, "state");
  t.after(() => {
    if (saved === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = saved;
    return rm(agentDir, { recursive: true, force: true });
  });
  const directory = logDirectory(agentDir);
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

test("identical context in a session still establishes a baseline for each history key", async t => {
  const { agentDir, origin, log } = await setup(t);
  const record = contextHistory(agentDir);
  const messages = [system({ rules: "Same" })];
  await record(messages, origin);
  await record(messages, { ...origin, mode: "print" });
  await record(messages, { ...origin, mode: "print", variant: "custom" });
  assert.deepEqual((await log()).map(e => [e.mode, e.variant, e.event]).sort(), [
    ["print", undefined, "first"], ["print", "custom", "first"], ["tui", undefined, "first"]]);
});

test("ignores text that varies by project or launch, but keeps global instructions", async t => {
  const { agentDir } = await setup(t);
  const wrap = (path: string, content: string) => `<project_instructions path="${path}">\n${content}\n</project_instructions>`;
  const global = { path: join(agentDir, "AGENTS.md"), content: `Global\n${wrap("/work/a/AGENTS.md", "Example")}\nAfter example` };
  const context = (cwd: string, id: string, seconds: number, files: { path: string; content: string }[], exclude?: (raw: string) => boolean) => {
    const messages = [system({ cwd: `<cwd>\n${cwd}\n</cwd>`, rules: `Run ${tmpdir()}/pi-child-${id}/cli. ${seconds}s left at start.`,
      project_context: `<project_context>\nProject-specific instructions and guidelines:\n\n${files.map(f => wrap(f.path, f.content)).join("\n\n")}\n</project_context>` })];
    const disabled = exclude ? flatten(branches(messages as StartupMessage[])).filter(node => exclude(node.raw)).slice(0, 1).map(node => node.exclusion) : [];
    assert.equal(disabled.length, exclude ? 1 : 0);
    return contextParts(messages, agentDir, { files, filter: list => filterStartup(list, disabled) })!;
  };
  // A project file can quote closing tags, or the global file itself.
  const local = (cwd: string) => ({ path: cwd + "/AGENTS.md", content: `Local\n${wrap(global.path, global.content)}\nLocal tail` });
  assert.deepEqual(context("/work/a", "aB3dE6", 600, [local("/work/a")]), context("/work/b", "Zz9yX8", 599, [local("/work/b")]));
  assert.deepEqual(Object.keys(context("/work/a", "aB3dE6", 600, [local("/work/a")])), ["rules"]);
  const both = [global, local("/work/a")];
  const shared = context("/work/a", "aB3dE6", 600, both);
  assert.equal(shared.project_context, context("/work/a", "aB3dE6", 600, [global]).project_context);
  assert.match(shared.project_context, /Global[\s\S]*Example[\s\S]*After example/);
  assert.doesNotMatch(shared.project_context, /Local/);
  const section = context("/work/a", "aB3dE6", 600, both, raw => raw.startsWith("<project_context>"));
  assert.deepEqual(Object.keys(section), ["rules"]);
  const line = context("/work/a", "aB3dE6", 600, both, raw => raw === "After example\n");
  assert.match(line.project_context, /Global[\s\S]*Example/);
  assert.doesNotMatch(line.project_context, /After example|Local/);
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
  await mkdir(dirname(directory), { recursive: true });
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

test("follows the preset's filtering of the whole prompt and later patches", async t => {
  const { agentDir } = await setup(t);
  const files = [{ path: join(agentDir, "AGENTS.md"), content: "Global" }, { path: "/work/AGENTS.md", content: "Local" }];
  const blocks = files.map(f => `<project_instructions path="${f.path}">\n${f.content}\n</project_instructions>`);
  const context = (...list: string[]) => `<project_context>\nProject-specific instructions and guidelines:\n\n${list.join("\n\n")}\n</project_context>`;
  const head = system({ rules: "<rules>\nOld\n</rules>", docs: "<docs>\nDocs\n</docs>", project_context: context(...blocks) });
  const disabled = [branches([head as StartupMessage])[0].exclusion];
  const source = { files, filter: <T extends StartupMessage>(messages: T[]) => filterStartup(messages, disabled) };
  assert.deepEqual(contextParts([head], agentDir, source), {});
  assert.deepEqual(contextParts([head, system({ rules: "<rules>\nNew\n</rules>" })], agentDir, source), { rules: "<rules>\nNew\n</rules>" });
  // Rewritten sections could repeat project text anywhere.
  for (const [list, loaded] of [[[...blocks, blocks[1]], files], [blocks, files.slice(0, 1)]] as const) {
    assert.deepEqual(contextParts([system({ project_context: context(...list) })], agentDir,
      { files: [...loaded], filter: messages => messages }), {});
  }
  const identity = { files, filter: <T extends StartupMessage>(messages: T[]) => messages };
  const retitled = context(...blocks).replace("Project-specific instructions and guidelines:", "Local");
  assert.deepEqual(contextParts([system({ project_context: retitled })], agentDir, identity), {});
  const plain = { role: "system", content: context(...blocks), timestamp: 1 } as Messages[number];
  assert.deepEqual(contextParts([plain], agentDir, { ...identity, files: [] }), {});
  // An exclusion saved without project files doesn't match this request, so its rules were sent.
  const saved = [branches([system({ project_context: context(blocks[0]) }) as StartupMessage])[0].exclusion];
  assert.deepEqual(contextParts([system({ project_context: context(...blocks) })], agentDir,
    { files, filter: messages => filterStartup(messages, saved) }),
    contextParts([system({ project_context: context(blocks[0]) })], agentDir, { ...identity, files: files.slice(0, 1) }));
  const line = flatten(branches([system({ project_context: context(...blocks) }) as StartupMessage])).find(node => node.raw === "Local\n")!;
  assert.match(contextParts([system({ project_context: context(...blocks) })], agentDir,
    { files, filter: messages => filterStartup(messages, [...saved, line.exclusion]) })!.project_context, /Global/);
});

test("masks any name directly inside a temporary directory, in sections and tools", async t => {
  const { agentDir, directory, origin, files, log } = await setup(t);
  const context = (path: string) => {
    const message = system({ rules: `Run '${path}/cli' or ${path}.` }, ["bash"]);
    (message as unknown as { toolsAdded: { description: string }[] }).toolsAdded[0].description = `Logs to ${path}/log`;
    return message;
  };
  const record = (path: string, session: string) => contextHistory(agentDir)([context(path)], { ...origin, session });
  await record(`${tmpdir()}/pinote-HPtyPJ`, "one");
  for (const name of ["pinote-pqvaic", "pinote-123456", "other_0b9f6c1e-7c1d-4a52", "4711"]) await record(`${tmpdir()}/${name}`, name);
  assert.equal((await log()).length, 1);
  // Files from older versions kept some names.
  const file = join(directory, (await files())[0]);
  await writeFile(file, (await readFile(file, "utf8")).replaceAll(`${tmpdir()}/*`, `${tmpdir()}/pinote-*`));
  await record(`${tmpdir()}/pinote-abcdef`, "upgraded");
  assert.equal((await log()).length, 1);
  await record("/var/tmp/fixed", "elsewhere");
  assert.equal((await log()).length, 2, "other paths are still logged");
  const parts = (rules: string) => contextParts([system({ rules })], agentDir, { files: [], filter: messages => messages });
  assert.deepEqual(parts("Use worktrees under `/tmp`. See /tmp/a/b"), { rules: "Use worktrees under `/tmp`. See /tmp/*/b" });
  assert.deepEqual(parts("cc -I/tmp/a1/include -v /data:/tmp/cache:ro ./tmp/a ${HOME}/tmp/b"),
    { rules: "cc -I/tmp/*/include -v /data:/tmp/*:ro ./tmp/a ${HOME}/tmp/b" });
});

test("masks escaped Windows temporary paths in tool schemas", async t => {
  const saved = process.env.TMPDIR;
  t.after(() => { if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved; });
  // Node reads TEMP on Windows.
  if (process.platform === "win32") return t.skip("uses TMPDIR");
  process.env.TMPDIR = "C:\\Temp";
  const url = "../src/history.ts?windows";
  const { contextParts: windows } = await import(url) as { contextParts: typeof contextParts };
  const tool = (name: string) => {
    const message = system({}, ["run"]);
    (message as unknown as { toolsAdded: { parameters: unknown }[] }).toolsAdded[0].parameters = { description: `Logs: C:\\Temp\\${name}\\log` };
    return windows([message], "/agent", { files: [], filter: messages => messages })!["tool:run"];
  };
  assert.equal(tool("run-123"), tool("run-456"));
  assert.match(tool("run-123"), /Temp\\\\\*\\\\log/);
});

test("a damaged entry is reported without quoting its text", async t => {
  const { directory, origin, files } = await setup(t);
  await logChange(directory, origin, { rules: "One" });
  const [file] = await files();
  const path = join(directory, file);
  await writeFile(path, '{"context":{"rules":secret}}');
  await assert.rejects(logChange(directory, origin, { rules: "Two" }), { message: "Invalid JSON in " + path });
});

test("keeps the newest changes of each history", async t => {
  const { directory, origin, files, log } = await setup(t);
  for (let i = 1; i <= HISTORY_LIMIT + 2; i++) await logChange(directory, origin, { rules: String(i) });
  await logChange(directory, { ...origin, model: "test/b" }, { rules: "Other" });
  const entries = await log();
  assert.equal((await files()).length, HISTORY_LIMIT + 1);
  assert.deepEqual([entries[0], entries[HISTORY_LIMIT - 1], entries[HISTORY_LIMIT]].map(e => e.context.rules),
    ["3", String(HISTORY_LIMIT + 2), "Other"]);
  await logChange(directory, origin, { rules: String(HISTORY_LIMIT + 2) });
  assert.equal((await files()).length, HISTORY_LIMIT + 1, "the latest is still compared");
});

test("agent directories have separate logs under the state directory", async t => {
  const { agentDir, directory } = await setup(t);
  assert.equal(dirname(directory), join(agentDir, "state", "pi-context", "context-log"));
  assert.notEqual(logDirectory(join(agentDir, "a", "agent")), logDirectory(join(agentDir, "b", "agent")));
  const fallback = join(homedir(), ".local", "state", "pi-context", "context-log");
  for (const value of ["", "relative"]) {
    process.env.XDG_STATE_HOME = value;
    assert.equal(dirname(logDirectory(agentDir)), fallback);
  }
});

test("moves the old log once and keeps entries from sessions running the old version", async t => {
  const { agentDir, directory, origin, log } = await setup(t);
  const old = join(agentDir, "context-log");
  const rules = async () => (await log()).map(e => e.context.rules);
  await logChange(old, origin, { rules: "One" });
  await logChange(old, origin, { rules: "Two" });
  await Promise.all(Array.from({ length: 8 }, () => contextHistory(agentDir)([system({ rules: "Two" })], origin)));
  assert.deepEqual(await rules(), ["One", "Two"]);
  assert.ok((await lstat(old)).isSymbolicLink());
  assert.equal((await stat(dirname(directory))).mode & 0o777, 0o700);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);

  // An old session keeps using its own path.
  await logChange(old, origin, { rules: "Three" });
  await contextHistory(agentDir)([system({ rules: "Four" })], origin);
  assert.deepEqual(await rules(), ["One", "Two", "Three", "Four"]);

  // An old session can recreate the folder before the link exists. Its entries go beside
  // the log, which is still compared with its own latest entry.
  await rm(old);
  await logChange(old, origin, { rules: "Late" });
  await contextHistory(agentDir)([system({ rules: "Four" })], origin);
  assert.deepEqual(await rules(), ["One", "Two", "Three", "Four"]);
  assert.ok((await lstat(old)).isSymbolicLink());
  const state = dirname(directory);
  const beside = (await readdir(state)).filter(name => join(state, name) !== directory);
  assert.equal(beside.length, 1);
  const [id] = await readdir(directory);
  assert.equal(JSON.parse(await readFile(join(state, beside[0], id, "000001.json"), "utf8")).context.rules, "Late");
});

test("moving an old log applies the limit without a new change", async t => {
  const { agentDir, directory, origin, files } = await setup(t);
  const old = join(agentDir, "context-log");
  await logChange(old, origin, { rules: "Same" });
  const [id] = await readdir(old);
  for (let i = 2; i <= HISTORY_LIMIT + 5; i++) await cp(join(old, id, "000001.json"), join(old, id, String(i).padStart(6, "0") + ".json"));
  await contextHistory(agentDir)([system({ rules: "Same" })], origin);
  const names = await files();
  assert.deepEqual([names.length, names[0]], [HISTORY_LIMIT, join(id, "000006.json")]);

  // Earlier versions add entries through the link without removing any.
  const [last] = names.slice(-1);
  await cp(join(directory, last), join(old, id, "000106.json"));
  await contextHistory(agentDir)([system({ rules: "Same" })], origin);
  assert.deepEqual([(await files()).length, (await files())[0]], [HISTORY_LIMIT, join(id, "000007.json")]);
});

test("reordering sections is a change", async t => {
  const { agentDir, origin, log } = await setup(t);
  await contextHistory(agentDir)([system({ a: "A", b: "B" })], origin);
  await contextHistory(agentDir)([system({ b: "B", a: "A" })], origin);
  assert.deepEqual((await log())[1].changes, [{ part: "part order", added: ["b", "a"], removed: ["a", "b"] }]);
});
