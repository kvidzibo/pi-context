import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { reason } from "./profile.ts";

/** Edit one value, starting with the current one. A value that `apply` rejects stays in the field with the reason above it. */
export async function ask(ctx: ExtensionCommandContext, title: string, description: string, value: string, apply: (input: string) => void) {
  let problem = "";
  while (true) {
    const input = await ctx.ui.editor([title, problem && "⚠ " + problem, description].filter(Boolean).join("\n"), value);
    if (input === undefined) return false;
    try { apply(input.trim()); return true; }
    catch (error) { problem = reason(error); value = input; }
  }
}
