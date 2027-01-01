# Startup preview, exclusions and tool descriptions

Use the **Startup** tab of `/pi-context` to choose what a preset leaves out or rewrites.

## How tokens are estimated

Estimates divide the character count by a ratio for the model:

| Models | Characters per token |
| --- | --- |
| Claude 5 and newer | 2.5 |
| All others | 4 |

The ratios come from the input that providers reported for text added between requests. Claude 5 models measured 2.3–2.5 and GPT 5.6–6.3 models 3.7–4.0. Older Claude models were not measured.

Startup text differs from that mix, and providers add their own instructions. In recorded first requests, GPT estimates were about 20% too high and Claude estimates about 15% too low. Code, JSON and non-English text use more tokens than prose. Compare presets with the estimate, and use [First request](live.md#live-context) for the real size.

## Preview and exclusions

Default shows no savings in the footer. To exclude content, create or edit a named preset, save it and assign it to the model.

The total estimates remaining text and serialized declarations with the [ratio for the current model](#how-tokens-are-estimated), not billed usage. Each bar is relative to the largest top-level source. Parent totals include descendants and markup. Tool declarations are grouped by their current registered source (matched by name, not historical provenance). Space on a tool group changes exact exclusions for the listed declarations, **not** whether the extension loads.

The source/section tree shows initial system instructions, tool declarations, and extension-message text before the first user message—not conversation history. An unmarked branch is included. **Partial** means some descendants are excluded. **Excluded** marks an explicit exclusion; **Inherited** means a parent is excluded. Both show the tokens they save, e.g. **−1,096**. Parent exclusions cover descendants; enable the parent before changing an inherited exclusion. Tool declarations are selectable only as whole tools; their schemas are read-only. Fenced code blocks, including those opened on a list marker line, and indented examples do not create heading or source boundaries. If an unterminated fence contains source tags, or a fence crosses file-closing/opening tags, the range is labeled **Unsplit context (ambiguous source delimiters)**: it can be read or excluded as a whole, but granular exclusions are not applied to guessed file boundaries.

- Highlight a branch to preview its text, including excluded content. A tool group lists each tool with its first sentence; a single tool shows its description and parameters. For tools with description overrides, the preview shows the replacement. **p** switches between the side and bottom previews.
- **Enter** expands/collapses a branch, or reads a leaf. **→** opens a branch or moves into it; **←** collapses it or moves to its parent. Configured Pi tree-fold keys also work.
- **Space** on a named preset disables/restores the selected branch. Restoring a parent preserves its individually disabled descendants.
- **v** reads the full original branch, with its source and breadcrumb. For tools, this is the exact JSON declaration. **Tab** switches between original text and normalized YAML. Both are read-only views of the selected source, **including disabled text**, not the filtered request.
- In the reader, use the configured selection/page keys to scroll, **Home/End** to jump, and **Esc** to return to the same tree selection. Escape from the tree returns to Presets.

Default always opens on the live baseline. After the first request, press **a** on Default’s Startup tab to inspect the **Captured snapshot**. Press **a** to return to the baseline or **Esc** to go to Presets. The snapshot records the prefix before the first user message and can include a different preset’s instructions. It does not set the baseline.

Default’s expansion state persists in the active session branch across `/reload`, resume, and forks. Named preset exclusions apply on each normal model call, including tool follow-ups and later system patches. Filtering does not rewrite stored history or affect later chat messages, tool results or images. Source scope, exact text and duplicate occurrence/count must match; changed or ambiguous branches remain enabled. A quoted `project_instructions` wrapper in an extension message belongs to that message, not the file. Repeated sections of the same name or files with the same path share a duplicate count, so adding or removing a copy invalidates exclusions for duplicated text.

When a tool, section or file you excluded changes, such as **Rules** after you turn on a bundled rule, it is sent again. The preset editor then warns above the list and marks the row **⚠ Sent again** in Startup. Press **Space** on that row to exclude the new text; the older version stays saved in case it returns. Restoring the row hides the warning until you reopen the preset. The warning skips exclusions that ship with bundled presets, because those list text for several models and tool sets.

**Upgrading:** Legacy top-level `disabled` entries in `$PI_CODING_AGENT_DIR/context-settings.json` (normally `~/.pi/agent/context-settings.json`) and session exclusions are ignored, not applied to new presets. To reuse old exclusions, copy them into a named preset’s `disabled` array. To restore automatic instruction matching, select **Match model** in that preset. Existing named presets keep their settings.

On a named preset with exclusions, press **a** to ask the model to edit the source files. After you confirm, the menu closes, unsaved changes are discarded and the excluded text is sent as quoted evidence in a user request.

The request includes loaded file paths and matching line numbers, symlink targets, changed-file warnings, tool provenance and generated-file source headers where available. It flags exclusions that no longer match the projected startup. Built-in, CLI, and extension-generated text may have no exposed file origin; the request says so rather than naming an instruction file that happens to contain the same text. It asks the model to verify sources, edit authoritative files rather than generated outputs, regenerate and validate, and ask about ambiguous origins. The extension itself does not edit instruction files. Reload or a new session may be necessary after those edits.

## Tool description overrides

In a local preset’s **Startup** tab, **Compact tool parameters** shortens parameter descriptions on outgoing Read, Bash, Edit and Write declarations. Only bundled Minimal enables it by default. Linked copies inherit the setting unless overridden. A tool must match Pi’s built-in source and a known stock schema exactly; custom or changed schemas pass through. The toggle is independent of top-level description edits and never changes field types, required fields or validation.

Select a preset in **Presets** to see which tool or parameter descriptions it changes in the current projection. This is separate from the number of local overrides on a linked preset. **Override** marks affected tool groups and tools. The startup table and Startup tab show the estimated token change beside the badge when space permits. Group changes compare the same included tools, so exclusions don’t count as description savings. Highlight a collapsed Startup group to preview replacements. **v** still shows the originals. In a preset’s Extensions tab, the badge refers to Startup; live token counts still describe the registered tools.

In a named preset’s **Startup** tab, expand a tool group, select an included tool and press **e**. Edit the description the model sees without changing the tool’s parameters, grammar or execution. **Tab** switches between editing and scrolling the original (one pane at a time below 80 columns). The estimates update as you type.

- **Enter** inserts a line. **F3** clears the editor. **F4** restores the registered description, removing the override when saved.
- **Ctrl+Enter** or **F2** applies the edit to the draft. **Ctrl+S** saves the entire preset. **Esc** cancels the edit. If you changed the text, press **Esc** again to discard it.
- **Override** marks edited tools. The preview shows the replacement; **v** still reads the original declaration. Restoring an excluded tool retains its override.

Top-level description overrides are stored in `context-settings.json` by tool name and registered source path. They apply after exact exclusions on normal requests, including tool follow-ups. Pi’s appended Codemode return hints and older inline nested tool catalog are preserved. Other dynamically rewritten descriptions, tool listings in the prompt and tool discovery results are not replaced. Projected counts use the registered declarations, not provider-specific metadata. Review overrides after tool updates: the same name and path keep the replacement even when the registered documentation changes.
