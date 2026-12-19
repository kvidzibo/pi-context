import test from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { livePanel, liveSources } from "../src/live.ts";

test("Live replays prompt patches, compaction, and context replacements without restoring removed messages", () => {
  const session = SessionManager.inMemory();
  const tool = (name: string, description: string) => ({ name, description, parameters: { type: "object" } });
  session.appendMessage({ role: "system", content: "Base", sections: { rules: "obsolete", docs: "deleted" }, timestamp: 1,
    toolsAdded: [tool("read", "obsolete"), tool("bash", "deleted")] });
  session.appendMessage({ role: "user", content: "summarized away", timestamp: 2 });
  const id = session.appendMessage({ role: "user", content: "old request", timestamp: 3 });
  session.appendCompaction("compact summary", id, 10000);
  session.appendContextEdit(id, { content: "new request" });
  session.appendMessage({ role: "system", content: "", sections: { rules: "current", docs: null }, timestamp: 4,
    toolsRemoved: [{ name: "bash" }], toolsAdded: [tool("read", "updated"), tool("edit", "added")] });
  session.appendMessage({ role: "bashExecution", command: "hidden", output: "private", exitCode: 0,
    cancelled: false, truncated: false, excludeFromContext: true, timestamp: 5 });
  const panel = livePanel(session.buildSessionProjection().messages, { tokens: null, contextWindow: 100000, percent: null },
    { tab: "Live", split: false, selected: {} });
  assert.equal(panel.summary, "— / 100,000 tokens");
  const text = panel.items.flatMap(group => group.children!.map(child => child.raw)).join("\n");
  assert.match(text, /compact summary/);
  assert.match(text, /Base\n\ncurrent/);
  assert.match(text, /new request/);
  const startup = panel.items.find(group => group.source === "Startup")!;
  const declarations = startup.children!.find(item => item.label === "Tool declarations")!;
  assert.deepEqual(JSON.parse(declarations.raw), [tool("read", "updated"), tool("edit", "added")]);
  assert.doesNotMatch(text, /old request|summarized away|private|hidden|obsolete|deleted/);
});

test("Live links results by call ID and omits private metadata and binary data from the reader", () => {
  const groups = liveSources([
    { role: "assistant", timestamp: 1, api: "openai-responses", provider: "test", model: "test", stopReason: "toolUse",
      usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [
        { type: "thinking", thinking: "not displayed" },
        { type: "toolCall", name: "read", id: "a", arguments: { path: "photo.png" } },
        { type: "toolCall", name: "bash", id: "b", arguments: { command: "npm test" } },
      ] },
    { role: "toolResult", timestamp: 2, toolCallId: "b", toolName: "bash", isError: true,
      content: [{ type: "text", text: "failed" }], details: { key: "private" } },
    { role: "toolResult", timestamp: 3, toolCallId: "a", toolName: "read", isError: false,
      content: [{ type: "image", data: "base64data", mimeType: "image/png" }] },
  ]);
  assert.equal(groups[0].source, "Read");
  assert.equal(groups[0].children[0].label, "photo.png");
  assert.equal(groups[0].children[0].raw, "[Image · image/png]");
  assert.equal(groups[0].liveTokens, 1200);
  assert.equal(groups[1].children[0].label, "Call read");
  assert.equal(groups[2].children[0].label, "Error · npm test");
  assert.equal(groups[2].children[0].source, "Bash · Turn 1");
  assert.doesNotMatch(JSON.stringify(groups), /private|base64data|not displayed/);
});
