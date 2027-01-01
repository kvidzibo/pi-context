# Menu, startup table and bottom bar

What Pi Context shows at startup, in `/pi-context` and in the footer.

## Startup breakdown

At interactive Pi startup, a table shows the active preset and its estimated tokens. **Extension tools** groups declarations by source; **Prompt context** includes the base prompt and rules, instruction files, skills, startup messages and core tools. Declared messages, rules and sections are counted under their extension’s name; unclaimed messages count toward **Startup messages**. Rules from matched or selected rule files appear as **Model rules**; bundled rules stay in **Base prompt & rules**. Parentheses show tool counts. Bars share one scale. Each side shows up to eight sources, largest first, always including **Model rules** when present. Totals include all sources. Below 80 columns the sections stack. Run **`/pi-context`** and press **Enter** to inspect it in Startup. If the preset needs an extension reload, **Enter** offers that first.

This is a projection before the first request ([estimated](startup.md#how-tokens-are-estimated)), not billed usage. It uses the same exclusions as Presets and flags pending extension reloads. The projection includes skills contributed during startup discovery. Only an empty session marker is stored, outside model context. The table isn't replayed or added again on reload or session switches. Pi's `quietStartup` setting (`true` or `"header"`) suppresses it.

## Preview pane

Run **`/pi-context`** to open Presets. **↑/↓** move, **p** toggles the side preview (at least 80 columns; opens the reader on narrower terminals), **v** reads the full selection, and **Esc** goes back to Presets, then closes the menu. If you open Live directly with **`/pi-context live`**, **Esc** closes it until you visit another tab. Startup and bundled rules preview on the right when at least 40 columns remain beside the full list, otherwise below it. If the pane is too short for the full rule, the preview stays below. A manual **p** choice carries across tabs until you close the menu. Live has a separate preview, on by default.

## Menu tabs

The menu has four tabs: **Presets**, **Capture**, **Live** and **Settings**. **Enter** on a preset opens its own tabs: **Startup**, **Instructions** and **Extensions**. **Tab** and **Shift+Tab** switch between the tabs in the top row, and **Esc** returns to Presets. If the row doesn’t fit, it shows only the current tab.

| Tab | Controls |
| --- | --- |
| Presets | Compare startup costs. **Enter** on a bundle creates a linked draft, on a local preset opens it, and on a model assigns a preset. **u** uses the selected preset for the current model. **a** opens preset actions. |
| Startup | Expand sources with Enter. On local presets, **e** edits a tool description, Space excludes or restores a branch and **a** asks the model to edit the sources of excluded text. Default and bundled presets are read-only. |
| Instructions | Toggle bundled rules, choose a rule's variant by number, select rule files and choose how to handle the global AGENTS.md. Default shows the original global file and shared folder settings. |
| Extensions | Enter expands tool definitions. Space toggles user extensions for a preset, or asks to change Pi settings on Default. |
| Capture | Enter toggles recording, cycles the format, edits the output directory or editor command, or opens the directory. |
| Live | Inspect the current session as it changes. Enter expands a source or reads an entry. **s** switches between groups and the largest individual entries. |
| Settings | Choose what pi-context shows in the bottom bar. **Space** or **Enter** toggles a field. **r** restores defaults. |

While you edit a preset, **z** undoes the last change made in Startup, Instructions or Extensions. Opening, saving or discarding a draft clears the undo history. Every tab shows an unsaved draft, and **Ctrl+S** saves it from any of them. To continue editing, press **Enter** on **Unsaved draft** in Presets.

**Migrating from pi-model-rules and pi-extension-manager:** The standalone packages aren't required. Existing rule folders, `pi-model-rules.json`, Pi extension filters and `context-settings.json` are reused without importing or rewriting them. Disable the old packages and run `/reload`: pi-context doesn't detect them, so running both can apply rules twice and show duplicate startup tables or footers. Installing pi-context does not disable them automatically.

## Codemode output limit

In a local preset, open **Extensions → builtin:codemode → Output limit**. Press **Enter** to choose Pi default, 1,000, 2,000, 5,000 or a custom positive whole number of tokens. **Ctrl+S** saves the preset. No reload is needed for this setting. If an extension replaces the built-in with Pi’s own `createCodemodeExtension()`, the setting appears under that extension, and the limit and shortened description still apply.

**Bundled · Minimal** and **Bundled · Worker** use 3,000 tokens per script (`"codemode": { "maxOutputTokens": 3000 }`). Use **Presets → a → Customize** to change the limit while following other bundle updates. Default and existing presets without this setting inherit Pi’s default (currently 10,000). This does not enable Codemode.

The limit applies to returned text, not images, individual nested calls or direct tools. Pi estimates four characters per token, keeps the start and end of long output, and saves the full text to a temporary file. The notice adds a few tokens. An explicit first-line `// @options: {"max_output_tokens": 5000}` overrides the preset; a timeout alone preserves the preset limit.

## Codemode only

Pi's codemode can hide direct tools, so a model reaches them only from scripts. Pi has one setting for all models; pi-context can choose it **per model**. Open **Extensions → builtin:codemode → Codemode only** (later under **codemode**) and add a model. The list is saved immediately as `codemodeOnly` in `context-settings.json`, applies to all presets, and takes effect in each session after `/reload`. Other models follow Pi's `codemode.mode`. This doesn't enable Codemode itself: add `"+codemode"` to Pi's `defaultTools`.

While the list has a model, pi-context registers Pi's codemode itself through its `codemode` extension and turns `builtin:codemode` off in Pi's user settings. Removing the last model turns the built-in back on. If another extension also registers codemode, disable it first. Presets that limit extensions need the active entry enabled: `codemode` while the list has a model, `builtin:codemode` otherwise. Saving the list names the presets that would lose Codemode.

Pi lists the hidden tools in a `<codemode>` prompt section instead. Presets apply there too: shorter tool and parameter descriptions, and excluded guidelines. Estimates and exports show the section for the current model. To edit a hidden tool's description, open Startup with a model that isn't listed. Requires Pi 1.9 or later.

## Bottom bar

Open **`/pi-context` → Settings** (**Shift+Tab** from Presets). **Current** shows each field’s value even when hidden. Changes update the footer immediately and are saved for all sessions, independently of preset edits.

**Compactions** is on by default. The [Press icon](../src/press.svg) and the number of completed manual and automatic compactions appear at the end of the status, even on Default and at zero. The count follows the active branch across resumes and `/tree` navigation.

The icon is gold while auto-compaction is on and [dimmed](../src/press-off.svg) while it’s off. In fullscreen mode, click the icon or count to switch it. This only changes the current session, including after a resume or reload, and overrides project settings. Pi’s saved **Auto-compact** setting, other open sessions and new sessions are unaffected. A fork starts with the choice in effect at the point it was forked from. Changing **Auto-compact** in Pi’s `/settings` saves it as usual and ends the session’s own choice. A preset’s [Compact at](presets.md#compact-at) limit applies even while the icon is dimmed.

Named presets also show the Layers icon, preset name and estimated startup change in tokens and percent. **Live context** adds current usage even on Default, e.g. **149k / 256k**. Both counts round to the nearest thousand from 1k onward. The used count is right-aligned so the slash stays in place. Unknown counts after compaction are not treated as zero.

**Context limit** (`windowSize`) shows Pi’s auto-compaction threshold: the model window minus `compaction.reserveTokens`. The reserve defaults to 16,384 tokens and respects per-model overrides. Usage can temporarily exceed the threshold before Pi checks it. The optional percentage and bar use the same unrounded limit. A preset’s [Compact at](presets.md#compact-at) limit replaces this threshold, even while auto-compaction is off. Otherwise, if auto-compaction is off or there’s no valid positive threshold, the meter uses the full window. [Live](live.md#live-context) uses the same limit and percentage. Pi’s own footer still shows the full window.

The optional `footer` object in `$PI_CODING_AGENT_DIR/context-settings.json` accepts booleans. Omitted keys use these defaults:

```json
{
  "footer": {
    "icon": true, "preset": true, "tokenDelta": true, "percentDelta": true,
    "tokensUsed": false, "windowSize": false, "percentUsed": false, "usageBar": false,
    "compactions": true
  }
}
```
