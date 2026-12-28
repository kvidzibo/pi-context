import type { ExtensionCommandContext, ToolInfo } from "@earendil-works/pi-coding-agent";
import type { Preset } from "./preferences.ts";
import type { Item } from "./preview.ts";

// Settings follow Pi's codemode when an extension registers it through
// createCodemodeExtension(). Its description documents the option used below;
// an unrelated tool named codemode may not support it.
export function isPiCodemode(tool: ToolInfo): boolean {
  return tool.name === "codemode" && (tool.sourceInfo.path === "builtin:codemode" ||
    tool.description?.includes('// @options: {"max_output_tokens":') === true);
}

// Supply a default to Pi's own truncator. Leave explicit limits (including zero)
// and malformed directives alone so Pi retains its normal validation and errors.
export function withOutputLimit(code: string, limit: number): string {
  const prefix = "// @options:";
  const newline = code.indexOf("\n");
  const first = (newline < 0 ? code : code.slice(0, newline)).trimStart();
  if (!first.startsWith(prefix)) return `${prefix} {"max_output_tokens":${limit}}\n${code}`;
  const json = first.slice(prefix.length).trim();
  let options;
  try { options = JSON.parse(json); } catch { return code; }
  if (!options || typeof options !== "object" || Array.isArray(options) ||
      Object.hasOwn(options, "max_output_tokens") || newline < 0) return code;
  // Keep other option values verbatim rather than re-serializing them.
  const brace = code.indexOf("{");
  const comma = Object.keys(options).length ? "," : "";
  return `${code.slice(0, brace + 1)}"max_output_tokens":${limit}${comma}${code.slice(brace + 1)}`;
}

export function outputLimitItem(ctx: ExtensionCommandContext, preset?: Preset): Item {
  const current = preset?.codemode?.maxOutputTokens;
  const value = current === undefined ? "Pi default" : current.toLocaleString("en-US") + " tokens";
  const hint = "Default text budget per script. An explicit max_output_tokens takes precedence.";
  return {
    id: "codemode:output-limit", label: "Output limit", value, source: "builtin:codemode",
    hint, raw: `${value}\n${hint}\nPi keeps the start and end of long output and saves the full text to a temporary file.`,
    enter: preset ? async () => {
      const limits = [1000, 2000, 5000];
      const choices = ["Pi default", ...limits.map(n => n.toLocaleString("en-US") + " tokens"), "Custom…"];
      const choice = await ctx.ui.select(`Codemode output limit · ${value}`, choices);
      if (!choice) return;
      if (choice === choices[0]) { delete preset.codemode; return; }
      let limit = limits[choices.indexOf(choice) - 1];
      if (choice === "Custom…") {
        const input = await ctx.ui.input("Output limit in tokens", "e.g. 3000");
        if (input === undefined) return;
        limit = Number(input);
        if (!/^\d+$/.test(input.trim()) || !Number.isSafeInteger(limit) || limit <= 0) {
          throw new Error("Enter a positive whole number of tokens.");
        }
      }
      preset.codemode = { maxOutputTokens: limit };
    } : undefined,
  };
}
