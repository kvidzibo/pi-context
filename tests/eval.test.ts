import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cases } from "../eval/cases.ts";
import { incomplete, measure, paired, spent, type Entry, type Run } from "../eval/measure.ts";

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
  assert.deepEqual(count(...script("a", "cat tests/a.test.ts", saved), ...script("b", "cat tests/b.test.ts")), [1, 0]);
  assert.deepEqual(count(...script("a", "git log", saved), ...script("b", `tail ${saved}`)), [1, 1]);
  const { turns, tokens, scripts, finished } = measure([...script("a", "ls"), answer]);
  assert.deepEqual([turns, tokens, scripts, finished], [2, 232, 1, true]);
  assert.equal(measure(script("a", "ls")).finished, false);
});

test("the read-only cases accept only the exact answer", () => {
  for (const { expected, grade } of [cases.trace, cases.review, cases.incidents]) {
    const answer = expected!();
    assert.equal(grade!(`Some {prose}.\n${JSON.stringify(answer)}`), true);
    for (const [key, value] of Object.entries(answer)) {
      assert.equal(grade!(JSON.stringify({ ...answer, [key]: Array.isArray(value) ? value.slice(1) : "" })), false);
    }
    assert.equal(grade!(Object.values(answer).join(" ")), false);
  }
});

test("the limit eval runs provider failures again, but not timeouts", () => {
  const error: Entry = { type: "message", message: { role: "assistant", stopReason: "error", content: [] } };
  assert.deepEqual([incomplete(0, [answer]), incomplete("timeout", [])], [false, false]);
  assert.deepEqual([incomplete(0, []), incomplete(0, [error]), incomplete(1, [answer]), incomplete(null, [answer])], [true, true, true, true]);
});

test("the limit eval scores only groups that ran with every limit", () => {
  const run = (name: string, rep: number, limit: number) => ({ run: { case: name, rep, limit, status: 0, seconds: 1 } satisfies Run });
  const whole = [run("a", 1, 3000), run("a", 1, 5000)];
  assert.deepEqual(paired([...whole, run("a", 2, 3000), run("b", 1, 5000)], [3000, 5000]), whole);
});

test("the limit eval's spending includes interrupted sessions and ignores links, pipes and other JSON", { skip: process.platform === "win32" }, t => {
  const out = mkdtempSync(join(tmpdir(), "pi-context-eval-test-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  for (const name of ["a-1-3000", "a-1-3000-interrupted-1"]) {
    const dir = join(out, "runs", name, "home/.pi/agent/sessions/x");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "s.jsonl"), JSON.stringify(answer) + "\nnull\n{\"type\":\"message\"}\n");
    symlinkSync(join(dir, "s.jsonl"), join(dir, "link.jsonl"));
    execFileSync("mkfifo", [join(dir, "pipe.jsonl")]);
  }
  assert.equal(spent(out), 0.02);
});
