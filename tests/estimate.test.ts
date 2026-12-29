import test from "node:test";
import assert from "node:assert/strict";
import { charsPerToken, estimateFor } from "../src/estimate.ts";
import { liveSources } from "../src/live.ts";

test("estimates follow the measured model family, but keep a fixed size for images", t => {
  for (const model of ["claude-bridge/claude-opus-5-6", "openrouter/anthropic/claude-sonnet-5.6", "bedrock/us.anthropic.claude-fable-5-2-v1:0"]) {
    assert.equal(charsPerToken(model), 2.5, model);
  }
  for (const model of ["openai-codex/gpt-6.3-astra", "anthropic/claude-sonnet-4-20250514", "anthropic/claude-3-5-sonnet", ""]) {
    assert.equal(charsPerToken(model), 4, model);
  }
  t.after(() => estimateFor(""));
  estimateFor("claude-bridge/claude-opus-5-6");
  const [user] = liveSources([{ role: "user", timestamp: 1, content: [
    { type: "text", text: "x".repeat(1000) }, { type: "image", data: "", mimeType: "image/png" }] }]);
  assert.equal(user.liveTokens, 400 + 1200);
});
