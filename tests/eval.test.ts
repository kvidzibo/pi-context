import assert from "node:assert/strict";
import test from "node:test";
import { cases, expiredIds } from "../eval/cases.ts";
import { measure, type Entry } from "../eval/measure.ts";

const usage = { input: 10, output: 5, cacheRead: 100, cacheWrite: 1, cost: { total: 0.01 } };
function script(id: string, code: string, path?: string): Entry[] {
  return [
    { type: "message", message: { role: "assistant", stopReason: "toolUse", usage, content: [{ type: "toolCall", id, name: "codemode", arguments: { code } }] } },
    { type: "message", message: { role: "toolResult", toolName: "codemode", toolCallId: id, content: [{ type: "text", text: "…" }], details: { fullOutputPath: path } } },
  ];
}
const answer: Entry = { type: "message", message: { role: "assistant", stopReason: "stop", usage, content: [{ type: "text", text: "done" }] } };

test("the limit eval counts cut results and the rereads that follow within two requests", () => {
  const saved = "/tmp/pi-codemode-1.txt";
  const count = (...entries: Entry[]) => { const { cut, rereads } = measure([...entries, answer]); return [cut, rereads]; };
  assert.deepEqual(count(...script("a", "cat src/a.ts"), ...script("b", "cat src/a.ts")), [0, 0]);
  assert.deepEqual(count(...script("a", "cat src/a.ts", saved), ...script("b", "cat src/b.ts")), [1, 0]);
  assert.deepEqual(count(...script("a", "cat src/a.ts", saved), ...script("b", "ls"), ...script("c", "sed -n 9p ./src/a.ts")), [1, 1]);
  assert.deepEqual(count(...script("a", "cat src/a.ts", saved), ...script("b", "ls"), ...script("c", "ls"), ...script("d", "cat src/a.ts")), [1, 0]);
  assert.deepEqual(count(...script("a", "git log", saved), ...script("b", `tail ${saved}`)), [1, 1]);
  const { turns, tokens, scripts, finished } = measure([...script("a", "ls"), answer]);
  assert.deepEqual([turns, tokens, scripts, finished], [2, 232, 1, true]);
  assert.equal(measure(script("a", "ls")).finished, false);
});

test("the incident answer must list exactly the expired credentials", () => {
  const { grade } = cases.incidents;
  const ids = expiredIds();
  assert.equal(grade!(`Seven match.\n${JSON.stringify({ ids })}`), true);
  assert.equal(grade!(JSON.stringify({ ids: ids.slice(1) })), false);
  assert.equal(grade!("INC-103"), false);
});
