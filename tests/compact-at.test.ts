import assert from "node:assert/strict";
import test from "node:test";
import { SettingsManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { compactAtItem, overrideCompaction } from "../src/compact-at.ts";
import { defaultPreset } from "../src/preferences.ts";

test("a preset limit replaces Pi's compaction threshold for its session only", () => {
  const compaction = { enabled: false, reserveTokens: 8000, keepRecentTokens: 20_000 };
  const manager = SettingsManager.inMemory({ compaction }), other = SettingsManager.inMemory({ compaction });
  const model = (contextWindow: number) => ({ provider: "test", id: "model", contextWindow }) as Parameters<typeof manager.getCompactionSettings>[0];
  let limit: number | undefined = 200_000;
  const restore = overrideCompaction({ getSettings: () => manager.getSettings() } as ExtensionAPI, () => limit)!;
  assert.deepEqual(manager.getCompactionSettings(model(1_000_000)), { enabled: true, reserveTokens: 800_000, keepRecentTokens: 20_000 });
  assert.deepEqual(manager.getCompactionSettings(model(200_000)), compaction);
  assert.deepEqual(other.getCompactionSettings(model(1_000_000)), compaction);
  assert.equal(manager.getCompactionEnabled(), false);
  limit = 10_000;
  assert.equal(manager.getCompactionSettings(model(1_000_000)).keepRecentTokens, 5000);
  limit = undefined;
  assert.deepEqual(manager.getCompactionSettings(model(1_000_000)), compaction);
  limit = 200_000;
  restore();
  assert.deepEqual(manager.getCompactionSettings(model(1_000_000)), compaction);
});

test("Compact at accepts token counts and k, and clears when blank", async () => {
  const preset = defaultPreset();
  const enter = (input?: string) => compactAtItem({ ui: { input: async () => input } } as unknown as ExtensionCommandContext, preset).enter!();
  for (const [input, expected] of [["200k", 200_000], ["150,000", 150_000], [undefined, 150_000]] as const) {
    await enter(input);
    assert.equal(preset.compactAt, expected);
  }
  for (const input of ["9999", "1.5k", "lots"]) await assert.rejects(async () => enter(input), /at least 10,000/);
  await enter(" ");
  assert.ok(!Object.hasOwn(preset, "compactAt"));
});
