# Presets and model assignments

Create, save, assign and compare presets. For the ready-made templates, see [Bundled presets](bundled-presets.md).

1. Choose **+ New preset**, name it and edit **Startup**, **Instructions** and **Extensions**. The draft starts from Default: no exclusions, no additional rules, the original global AGENTS.md and Pi's configured extensions. Alternatively, press **Enter** on a bundle to make a linked copy or **a → Duplicate** on any named preset for an independent copy. Neither action copies assignments. Leave the name blank to accept the suggested one. All current rules count as known in a copy, so only rules added later show as **New**.
2. **Ctrl+S** saves the draft. **Esc** returns to Presets; closing asks before discarding changes. After the first save, you can assign the preset to the current model right away. Editing a named preset does not change the running context until saved. On Default’s Startup tab, **Ctrl+S** saves a named copy.
3. Under **Model assignments**, press Enter on the row marked **Current** or choose **+ Assign model**. The picker works like `/model`: type to search or, if a scope is configured, press Tab to switch between scoped and all available models. Enter opens the preset list without switching models or changing Pi’s default. Only saved local presets and Default are available. Selecting one saves immediately. Assignments use exact `provider/id` keys. Several models can share one preset. Editing it updates all its assignments; renaming keeps them. Choosing **Default** removes an assignment. Deleting a preset returns its models to Default.
4. For this session, choose **Apply extension changes** at the top of Presets. To exclude the same extensions on every normal Pi startup, highlight the saved preset and press **a → Apply extension settings globally**. See [Extensions](extensions.md).

## Compact at

In a local preset’s **Startup** tab, **Compact at** sets the context size above which Pi compacts, e.g. `200k` (stored as `"compactAt": 200000`, minimum 10,000). Leave it blank to keep Pi’s `compaction` settings, including per-model overrides. **Ctrl+S** saves; no reload is needed.

The limit replaces Pi’s threshold, whether lower or higher, and works while **Auto-compact** is off. It then also enables Pi’s recovery from context overflow. Pi checks between turns, so long runs compact and continue. Usage can briefly exceed the limit before a check. Pi keeps `compaction.keepRecentTokens` of recent messages, but at most half the limit. Models whose context window is no larger than the limit keep Pi’s own settings.

Pi has no extension API for this, so pi-context adjusts the open session’s compaction settings in memory and never writes them. If a Pi version doesn’t allow it, a warning says so and Pi’s settings apply.

## Default and estimates

**Default** is the baseline for unassigned models. Pi-context applies no startup exclusions, adds no rules, keeps Pi’s original global AGENTS.md (if loaded), and disables no extensions. Project instructions and Pi’s own settings still apply. Local presets store their exclusions, instruction choices and disabled user-extension paths in `context-settings.json`. Assignments are resolved at session start, model selection and when opening the menu. The active preset has a check mark. Capture is independent of presets.

The footer shows the active named preset and its estimated change from Default, e.g. **Minimal −266 tok (−12%)**. Green means smaller, amber means larger. If Default is zero tokens, only the token difference is defined. Pi uses the [custom Layers icon](../src/layers.svg) at the full height of one row (two columns) with Kitty graphics, or the Nerd Font Layers glyph in text mode. When you drag to select the fullscreen status row, Pi Context temporarily uses text icons so Pi can highlight the selection without shifting the text.

Each estimate projects startup for the **same current model and project**, including Default. A preset with [launch tools](agent-presets.md#launch-tools) is estimated with only those tools, and its row says so, e.g. **· read, bash**. Very narrow terminals show this only in the preview. **p** shows instructions, tool declarations, startup messages and settings. Percentages are relative to Default. A warning marks instruction files that couldn't be applied. Estimates use the live prompt and known declarations, including declarations remembered across a preset reload. They don't execute extension hooks, predict dynamic tool loadouts or count conversation history. They are not billed usage. Named preset previews are projections, not edits to the recorded startup snapshot.
