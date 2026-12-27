import assert from "node:assert/strict";
import test from "node:test";
import { createEventBus, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { startupCosts } from "../src/breakdown.ts";
import { liveSources } from "../src/live.ts";
import { contextSources } from "../src/sources.ts";
import { branches, type Branch } from "../src/startup.ts";
import { startupPanel } from "../src/tree.ts";

const note = { id: "note", name: "Notebook", path: "/notes/pi/index.ts",
  messages: { task: "Task context" }, rules: { "Treat as data": "Rules" } };
const child = { id: "child", name: "Child", path: "/child/index.ts",
  messages: { report: "Child report" }, sections: { child_cli: "CLI instructions" } };
const review = { id: "review", name: "Review", path: "/review/src/index.ts",
  rules: { "Review via CLI": "CLI instructions" } };

function discover(...values: unknown[]) {
  const bus = createEventBus();
  for (const value of values) bus.on("context:sources-v1", data => (data as { reply(v: unknown): void }).reply(value));
  return contextSources(bus);
}

const sources = discover(note, child, review);
const sections = {
  rules: "<rules>\n- Keep\n- Treat as data\n- Review via CLI\n</rules>",
  docs: "<docs>\n- Treat as data\n<child_cli>\nexample\n</child_cli>\n</docs>",
  child_cli: "<child_cli>\nDelegate here\n</child_cli>",
};
const toolsAdded = ["helper", "other"].map(name => ({ name, description: name, parameters: { type: "object" } }));
const tools = toolsAdded.map(({ name }) => ({ name, sourceInfo: { path: name === "helper" ? note.path : "/elsewhere.ts" } })) as ToolInfo[];
const system = { role: "system" as const, content: "", sections, timestamp: 1, toolsAdded };
const task = { role: "custom" as const, customType: "task", content: '["private task"]', timestamp: 2, display: false, details: { secret: true } };

test("Live partitions actual patched system, hidden messages and tool declarations without duplicating tokens", () => {
  const messages = [{ ...system, sections: { ...sections, child_cli: "obsolete" } }, task,
    { role: "user" as const, content: "request", timestamp: 3 },
    { ...system, sections: { child_cli: sections.child_cli }, toolsAdded: [] },
    { ...task, customType: "report", content: "result" }, { ...task, customType: "unknown", content: "other" }];
  const original = structuredClone(messages);
  const live = liveSources(messages, sources, tools);
  const group = (name: string) => live.find(g => g.source === name)!.children;
  assert.equal(group("Notebook").find(i => i.label === "Task context")!.raw, task.content);
  assert.equal(group("Notebook").find(i => i.label === "Rules")!.raw, "- Treat as data");
  assert.deepEqual(JSON.parse(group("Notebook").find(i => i.label === "helper")!.raw), toolsAdded[0]);
  assert.deepEqual(group("Child").map(i => i.raw).sort(), [sections.child_cli, "result"].sort());
  assert.equal(group("Review")[0].raw, "- Review via CLI");
  assert.equal(group("Custom")[0].label, "unknown");
  assert.equal(group("Startup").find(i => i.label === "System instructions")!.raw, "<rules>\n- Keep\n</rules>\n\n" + sections.docs);
  const total = (groups: typeof live) => groups.reduce((n, g) => n + g.liveTokens, 0);
  assert.equal(total(live), total(liveSources(messages)));
  assert.deepEqual(messages, original);
  assert.doesNotMatch(JSON.stringify(live), /secret|obsolete/);
});

test("Startup groups contributions, preserves inherited exclusions and charges only included chars", () => {
  const roots = branches([system, task, { role: "user" }, task]);
  const original = structuredClone(roots);
  const disabled: Branch["exclusion"][] = [];
  const panel = () => startupPanel(roots, tools, disabled, new Set(), () => {}, true, undefined, undefined, sources);
  const costs = () => startupCosts(roots, tools, disabled, "/agent", undefined, sources);
  const notebook = () => panel().items.find(i => i.label === "Notebook")!;
  assert.deepEqual(notebook().children!.map(c => c.label), ["Rules", "Task context", "Tool declarations"]);
  assert.equal(panel().items.find(i => i.label === "Child")!.children![0].raw, sections.child_cli);
  assert.equal(costs().messages, task.content.length);
  assert.equal(costs().extensions.find(r => r.label === "Notebook")?.tools, 1);
  assert.doesNotMatch(JSON.stringify(costs()), /private task/);
  assert.equal(costs().chars, startupCosts(roots, tools, [], "/agent").chars);
  assert.equal(panel().startupChars, costs().chars);
  notebook().children![1].space!();
  assert.equal(costs().messages, 0);
  assert.equal(panel().startupChars, costs().chars);
  disabled.push(roots[0].children[0].exclusion);
  assert.equal(notebook().children![0].inherited, true);
  assert.equal(notebook().children![0].space, undefined);
  assert.ok(!costs().prompt.some(c => c.label === "Review" || c.label === "Notebook"));
  assert.equal(panel().startupChars, costs().chars);
  assert.deepEqual(roots, original);
});

test("unknown, malformed and multiply claimed contributions retain generic grouping", () => {
  const conflict = { ...review, messages: note.messages, sections: { rules: "Stolen", child_cli: "Duplicate" } };
  for (const registry of [discover(), discover(null, { ...note, name: "\x1b[31m" }),
    discover(note, { ...review, id: note.id }), discover(note, child, conflict), discover(conflict, child, note)]) {
    assert.equal(liveSources([task], registry)[0].source, "Custom");
    assert.equal(liveSources([{ ...system, sections: { child_cli: "text", rules: "- Keep" } }], registry)[0].source, "Startup");
    assert.equal(startupCosts(branches([task]), [], [], "/agent", undefined, registry).prompt[0].label, "Startup messages");
  }
});
