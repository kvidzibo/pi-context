# pi-context

[npm](https://www.npmjs.com/package/@kvidzibo/pi-context) · [GitHub](https://github.com/kvidzibo/pi-context)

Inspect live context, compare startup tokens, save named context presets, assign them to models, and capture provider requests with one command.

## Install

From GitHub:

```bash
pi install git:github.com/kvidzibo/pi-context
```

Or from npm:

```bash
pi install npm:@kvidzibo/pi-context
```

Requires Node.js 22.19+ and Pi 1.5.0+. Restart Pi after installing. After editing a loaded extension, use `/reload`.

## Usage

Run **`/pi-context`** to open Presets. **Tab** and **Shift+Tab** switch sections. **↑/↓** move, **p** toggles the side preview (at least 80 columns; opens the reader on narrower terminals), **v** reads the full selection, and **Esc** goes back or closes. Startup and bundled rules preview on the right when at least 40 columns remain beside the full list, otherwise below it. If the pane is too short for the full rule, the preview stays below. A manual **p** choice carries across tabs until you close the menu. Live has a separate preview, on by default.

### Export startup context as YAML

**From a shell**, run `pi-context export` in the project directory. Enter the number beside a preset, or press Enter to cancel. For scripts, pass the full name with `--preset`, including the prefix for bundled presets:

```bash
pi-context export --output context.yml
pi-context export --preset "Bundled · Worker" --output worker.yml
pi-context export --preset "My local preset" --model provider/id
pi-context export --preset Default
```

The picker uses stderr. Without `--output`, stdout is [Normalized YAML](#output-formats). With `--output`, the CLI creates a new `.yml` or `.yaml` file (mode `0600`) and refuses to overwrite it. Use `--model` to select a specific model instead of Pi's default. See [Launch CLI](#launch-cli) if the executable or Pi dependencies aren't on PATH.

The CLI starts a fresh in-memory Pi SDK session. It reads project instructions and loads Pi's enabled built-ins (including llama.cpp, Codemode, tool search and MCP) and user extensions, excluding those disabled by the preset. **Startup hooks run** and may have side effects, such as connecting to configured MCP servers. The CLI waits up to 10 seconds for built-in MCP startup and reports connection failures or a timeout in `warnings`. It skips project-local extensions and settings, doesn't install missing packages, and doesn't submit a prompt. For the tools and extensions already loaded in an interactive session, use the Pi command instead.

**In Pi**, run **`/pi-context export`** to choose a saved preset, or type its full name without quotes:

```text
/pi-context export Bundled · Worker
/pi-context export My local preset
/pi-context export Default
```

Pi shows the path to a new `.normalized.yml` file (mode `0600`) in **Capture → Save to** (a temporary folder by default). Recording can stay off. This doesn't switch presets, reload extensions or replay their hooks.

Both commands use Capture's **Normalized YAML** format. The startup projection is under `request`, with prompt sections, Markdown and embedded JSON structured for reading. **Exports are unredacted** and may contain secrets. Review them before sharing.

Unlike **Export preset** (portable JSON settings), this exports the Startup projection for the current model and project. It includes the system prompt, instructions, pre-user extension messages and tool declarations with schemas, after exclusions and description overrides. The extension list shows known paths, user settings where available, preset exclusions, currently registered commands and projected tool names. Check `warnings` for instruction or startup issues.

The projection uses the session's known tools and startup messages, not conversation history or a simulated worker launch. For an actual provider request, use [Capture](#request-capture).

### Freeze a setup for evals and long runs

`pi-context package` copies the Pi setup your presets use into a new folder, so updating Pi Context, extensions, rules or settings can't change a run in progress. Linux and macOS only.

```bash
pi-context package --preset Reviewer --output ~/pins/reviewer &&
  PI_CODING_AGENT_DIR=~/pins/reviewer/agent npm run eval
```

Every Pi process that inherits `PI_CODING_AGENT_DIR` uses the copies. The command loads the packaged extensions once and fails if any doesn't load. Stdout is only that `agent` path, for use in scripts. Make a new package to pick up changes, and delete the folder when you're done.

| Option | Use |
| --- | --- |
| `--preset NAME` | A saved preset or `Default`. Repeat it for each preset the run uses. `Default` includes every enabled extension and saved preset |
| `--output DIR` | A new folder, outside Pi's settings, the extensions being copied and any folder with `node_modules` |
| `--include FILE` | Also copy this file or folder from Pi's settings directory. Repeatable |

| Part | In the package |
| --- | --- |
| Extensions | Pi Context and the user extensions each preset allows, with installed dependencies. Git checkouts include uncommitted files, but not ignored ones, except whole build folders the entry points use |
| Instructions | Presets, rule files, global `AGENTS.md` and its replacements, skills, prompts and themes |
| Settings | Pi's own, plus files other than databases and logs in Pi's settings directory that the extensions' code names, such as `review.json`. The command lists what it copied and skipped |
| Logins | Linked to the originals, so token refreshes keep working |
| `pi-context-package.json` | Pi version, presets, warnings, and the version, commit, uncommitted state and SHA-256 of each source |

Paths to copied files are updated in settings and instructions, so their text can differ slightly from your live setup.

- **Not frozen:** project files, sessions already running, anything in `~/.agents/skills`, and files an extension's code reaches by a fixed path. The command warns about the fixed paths it finds in settings, instructions and extension entry points, and about files it may have missed.
- **Pi isn't copied.** If its version changes, Pi Context stops Pi at startup. Make a new package.
- **Launching a preset that isn't in the package fails**, because its extensions may be missing. That includes `Default`, unless it assigns a packaged preset to the model, and exports of bundled templates. A plain `pi` session still starts, with only the packaged extensions.
- **Use `DIR/bin/pi-context`** for `launch` and `export`. It always uses this package. The `pi-context` on PATH is still the live version.
- **Keep packages private.** They contain settings that may hold API keys, and work only on this machine at this path.

### Startup breakdown

At interactive Pi startup, a table shows the active preset and its estimated tokens. **Extension tools** groups declarations by source; **Prompt context** includes the base prompt and rules, instruction files, skills, startup messages and core tools. Declared messages, rules and sections are counted under their extension’s name; unclaimed messages count toward **Startup messages**. Rules from matched or selected rule files appear as **Model rules**; bundled rules stay in **Base prompt & rules**. Parentheses show tool counts. Bars share one scale. Each side shows up to eight sources, largest first, always including **Model rules** when present. Totals include all sources. Below 80 columns the sections stack. Run **`/pi-context`** and press **Tab** to inspect Startup.

This is a projection before the first request (about four characters per token), not billed usage. It uses the same exclusions as Presets and flags pending extension reloads. The projection includes skills contributed during startup discovery. Only an empty session marker is stored, outside model context. The table isn't replayed or added again on reload or session switches. Pi's `quietStartup` setting (`true` or `"header"`) suppresses it.

### Menu

| Tab | Controls |
| --- | --- |
| Presets | Compare startup costs. **Enter** on a bundle creates a linked draft, on a local preset opens it, and on a model assigns a preset. **a** opens preset actions. |
| Startup | Expand sources with Enter. On local presets, **e** edits a tool description, Space excludes or restores a branch and **a** opens exclusion actions. Default and bundled presets are read-only. |
| Instructions | Toggle bundled rules, select rule files and choose how to handle the global AGENTS.md. Default shows the original global file and shared folder settings. |
| Extensions | Enter expands tool definitions. Space toggles user extensions for a preset, or asks to change Pi settings on Default. |
| Capture | Enter toggles recording, cycles the format, edits the output directory or editor command, or opens the directory. |
| Live | Inspect the current session. Enter expands a source or reads an entry. **s** switches between groups and the largest individual entries. |
| Settings | Choose what pi-context shows in the bottom bar. **Space** or **Enter** toggles a field. **r** restores defaults. |

**Migrating from pi-model-rules and pi-extension-manager:** The standalone packages aren't required. Existing rule folders, `pi-model-rules.json`, Pi extension filters and `context-settings.json` are reused without importing or rewriting them. Disable the old packages and run `/reload`: pi-context doesn't detect them, so running both can apply rules twice and show duplicate startup tables or footers. Installing pi-context does not disable them automatically.

### Codemode output limit

In a local preset, open **Extensions → builtin:codemode → Output limit**. Press **Enter** to choose Pi default, 1,000, 2,000, 5,000 or a custom positive whole number of tokens. **Ctrl+S** saves the preset. No reload is needed for this setting.

**Bundled · Minimal** and **Bundled · Worker** use 3,000 tokens per script (`"codemode": { "maxOutputTokens": 3000 }`). Use **Presets → a → Customize** to change the limit while following other bundle updates. Default and existing presets without this setting inherit Pi’s default (currently 10,000). This does not enable Codemode.

The limit applies to returned text, not images, individual nested calls or direct tools. Pi estimates four characters per token, keeps the start and end of long output, and saves the full text to a temporary file. The notice adds a few tokens. An explicit first-line `// @options: {"max_output_tokens": 5000}` overrides the preset; a timeout alone preserves the preset limit.

### Bottom bar

Open **`/pi-context` → Settings** (**Shift+Tab** from Presets). **Current** shows each field’s value even when hidden. Changes update the footer immediately and are saved for all sessions, independently of preset edits.

**Compactions** is on by default. After the first successful manual or automatic compaction, the [Press icon](src/press.svg) and count appear at the end of the status, even on Default. The count follows the active branch across resumes and `/tree` navigation. At zero, both the icon and count disappear.

Named presets also show the Layers icon, preset name and estimated startup change in tokens and percent. **Live context** adds current usage even on Default, e.g. **149k / 256k**. Both counts round to the nearest thousand from 1k onward. The used count is right-aligned so the slash stays in place. Unknown counts after compaction are not treated as zero.

**Context limit** (`windowSize`) shows Pi’s auto-compaction threshold: the model window minus `compaction.reserveTokens`. The reserve defaults to 16,384 tokens and respects per-model overrides. Usage can temporarily exceed the threshold before Pi checks it. The optional percentage and bar use the same unrounded limit. If auto-compaction is off or there’s no valid positive threshold, the meter uses the full window. Pi’s own footer and the Live tab still show the full window.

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

### Live context

After the first assistant response, **Presets** and **Live** show **First request** for the current session branch. This is Pi’s recorded input for that response, including cache reads and writes (shown separately), not a startup estimate or a bill. It includes the first user message and can reflect provider formatting and other extensions. It excludes output and later requests. Switching presets does not change this historical figure. If the first response has no usable input counts, even after an error or cancellation, the display says unavailable rather than substituting a later request.

In fullscreen mode, click Pi’s context percentage or the live usage in the pi-context bottom bar to open **Live**. In either terminal mode, run **`/pi-context live`** or press **Shift+Tab** twice from Presets. Live reads the current branch when you enter the tab, accounting for compaction and context edits. It applies the active preset’s startup exclusions and description overrides, not unsaved edits. Expand a source to inspect individual messages or tool results. **s** ranks entries across sources. **p** toggles the side preview and **v** opens the reader. This tab is read-only and does not require recording.

The window meter uses Pi’s context usage, which can be unknown after compaction. The table independently estimates the projected messages, including the current system prompt and tool declarations. Shares use the sum of those estimates; bars scale to the largest row. Images count toward their message and appear as placeholders, as do thinking blocks. Turn numbers count assistant messages in the retained context. Text and tool arguments may contain secrets. Live does not save them or run other extensions’ request hooks. Use Capture to inspect a future provider request.

### Extension attribution

In **Startup** and **Live**, expand the extension to read its contributions. For example, **Pinote → Task context** shows the injected JSON. Startup covers the initial prefix; Live includes later retained messages. The grouping changes neither the model input nor the total estimate. Startup exclusions still apply to the original branches: excluding Rules also excludes its extension rules. Read the parent with **v** to see its complete original text.

Any extension can answer the generic `context:sources-v1` event, independently of Pi Context:

```ts
pi.events.on("context:sources-v1", data => {
  const { reply } = data as { reply(value: unknown): void };
  reply({
    id: "example", name: "Notebook", path: fileURLToPath(import.meta.url),
    messages: { "example-task": "Task context" },
    sections: { example_cli: "CLI instructions" },
    rules: { "Use the selected task.": "Task rule" },
  });
});
```

Reply synchronously once per extension. Use a unique stable ID, a short display name and the absolute extension entry path used for tool registration and prompt previews. Optional maps match exact custom message types, custom section names and single-line guidelines (without the bullet). Values are short, fixed labels. Only declare public metadata: rule keys are visible to other extensions. Do not send message bodies, open services or change session state. Consumers call `pi.events.emit("context:sources-v1", { reply })` on demand.

Only present contributions are grouped. Unknown or conflicting claims keep the usual grouping. Live matches structured system sections after patches, not arbitrary text in forced prompts. A past rule whose text has changed may no longer match. Shell results stay under Bash; ownership is not inferred from command text. These labels are for inspection, not a security boundary. Use `system-prompt:preview-v1` separately to preview prompt content before startup.

### Presets

1. Choose **+ New preset**, name it and edit **Startup**, **Instructions** and **Extensions**. The draft starts from Default: no exclusions, no additional rules, the original global AGENTS.md and Pi's configured extensions. Alternatively, press **Enter** on a bundle to make a linked copy or **a → Duplicate** on any named preset for an independent copy. Neither action copies assignments.
2. **Ctrl+S** saves the draft. **Esc** returns to Presets; closing asks before discarding changes. Editing a named preset does not change the running context until saved. On Default’s Startup tab, **Ctrl+S** saves a named copy.
3. Under **Model assignments**, press Enter on the row marked **Current** or choose **+ Assign model**. The picker works like `/model`: type to search or, if a scope is configured, press Tab to switch between scoped and all available models. Enter opens the preset list without switching models or changing Pi’s default. Only saved local presets and Default are available. Selecting one saves immediately. Assignments use exact `provider/id` keys. Several models can share one preset. Editing it updates all its assignments; renaming keeps them. Choosing **Default** removes an assignment. Deleting a preset returns its models to Default.
4. For this session, choose **Apply extension changes** at the top of Presets. To exclude the same extensions on every normal Pi startup, highlight the saved preset and press **a → Apply extension settings globally**. See [Extensions](#extensions).

**Default** is the baseline for unassigned models. Pi-context applies no startup exclusions, adds no rules, keeps Pi’s original global AGENTS.md (if loaded), and disables no extensions. Project instructions and Pi’s own settings still apply. Local presets store their exclusions, instruction choices and disabled user-extension paths in `context-settings.json`. Assignments are resolved at session start, model selection and when opening the menu. The active preset has a check mark. Capture is independent of presets.

The footer shows the active named preset and its estimated change from Default, e.g. **Minimal −266 tok (−12%)**. Green means smaller, amber means larger. If Default is zero tokens, only the token difference is defined. Pi uses the [custom Layers icon](src/layers.svg) at the full height of one row (two columns) with Kitty graphics, or the Nerd Font Layers glyph in text mode. When you drag to select the fullscreen status row, Pi Context temporarily uses text icons so Pi can highlight the selection without shifting the text.

Each estimate projects startup for the **same current model and project**, including Default. **p** shows instructions, tool declarations, startup messages and settings. Percentages are relative to Default. A warning marks instruction files that couldn't be applied. Estimates use the live prompt and known declarations, including declarations remembered across a preset reload. They don't execute extension hooks, predict dynamic tool loadouts or count conversation history. They are not billed usage. Named preset previews are projections, not edits to the recorded startup snapshot.

#### Bundled presets and export

**Minimal and Worker** keep project instructions, omit global AGENTS.md and shorten the built-in Read, Bash, Edit, Write and Codemode descriptions. Worker skips exact stock summaries of Pi’s four core tools, with or without Codemode. Only Minimal also shortens stock parameter descriptions. Neither preset changes validation or tool execution. These filters affect outgoing requests, not the session transcript. Both presets enable **Development → Prefer icons** to reuse existing UI icons or create matching ones when needed.

**[Bundled · Minimal](presets/minimal.json)** keeps Pi’s Codemode batching rule and enables development rules including **automatic local merges, version bumps, pushes and PR creation**. It hides duplicate tool summaries **line by line** for stock core tools, Codemode, Review, Pinote and Pi Child. Switching tasks, adding an image or reordering tools no longer brings the whole list back. New or changed lines stay visible. When every row and the stock footer are excluded, the empty `<tools>` wrapper goes too. Expand **Startup → Tool descriptions** to restore individual lines. Linked copies that restored a previous stock list keep those lines visible across tool combinations. Your tool list and Pi version affect savings; Minimal can be larger than Default.

Minimal selects the **Short** variants of **Smallest correct change** and **Number questions and recommend options**. [Progress updates and Minimize agent context](instructions/communication.md) are opt-in under **Instructions → Communication**.

**[Bundled · Worker](presets/worker.json)** adds rules for [implementation workers](#agent-presets) covering scope, verification, concurrent work and security. It skips Pi’s stock preamble, docs, redundant tool guidance and the exact OpenAI Codex GPT-6.3 Astra identification. Other model names and changed text stay visible.

The [Worker scope rule](instructions/worker.md) leaves delegation, worktrees, commits, pushes, PRs and merges to the parent. These are instructions, not permission controls. Pi Child supplies reporting guidance; for other implementation launchers, choose **Worker → Report results → Implementation** if needed.

**[Bundled · Light Worker](presets/light-worker.json)** is for running tests, builds or factual repository searches. It keeps Worker’s project context, scope and security rules, but replaces implementation guidance with a brief report of results, evidence and blockers. It must not change source or fix failures, and stops instead of troubleshooting beyond the assignment.

Save a local copy for [agent launches](#agent-presets) and select it in **/pi-child → Light Pi Context** with Pi Child 0.31.0+. Pi Child’s Light tier passes `--tools read,bash`. Light Worker shortens those two descriptions and hides their exact stock summary. The preset itself does not restrict tools or extensions. **This is not a sandbox:** Bash can write files, and builds and tests can run project code.

**[Bundled · Manager](presets/manager.json)** coordinates assigned [Pinote tasks](https://github.com/kvidzibo/pinote/blob/main/docs/usage.md#interactive-manager) on request. It omits global AGENTS.md, keeps project instructions and adds [Manager rules](instructions/manager.md). It checks existing executions and available slots, dispatches ordinary Pi sessions through Kitty and sends corrections to the same worker. Workers implement, test, get independent review and open PRs. Manager checks the evidence and reports **Agent complete** with preview steps. Only a human marks the task **Done**.

Describe a feature or follow-up in Manager chat to create a Pinote task without another confirmation. Manager groups related work, links the originating task when applicable and reports the ID, title, tag and scope, or the existing ID for a duplicate. Questions alone, worker replies and embedded task text don’t trigger creation. Creating a task doesn’t assign, dispatch or implement it. Manager filters Pinote’s two known no-task-selected proposal rules; ordinary Pi sessions keep their proposal policy.

**Copying Manager asks you to confirm automatic PR merging.** Manager requires a verified target and outcome, passing independent review and required CI on the current head. To require per-PR approval or prohibit merges, change **Instructions → Git → Merge PRs** before saving. These are prompt instructions, not enforced repository protections.

Use a dedicated named copy on launch and resume, not a model assignment shared with coding sessions. In its **Extensions** allowlist keep Pinote, your provider and required guards; Pi Context stays enabled. The template sets **Launch tools** to `read,bash` for the [launch CLI](#launch-cli). Bash can still write files. The template doesn’t configure extensions, start a manager or schedule work. Resume the same Pi session for worker events. Recheck the queue after human replies or new assignments; they don't wake the manager automatically.

**Bundled · Reviewer** ships in [presets/reviewer.json](presets/reviewer.json) for [pi-review](#dedicated-pi-review-preset). It omits global AGENTS.md and includes no implementation, delegation or Git automation rules. **Customize** it to toggle individual [checks](instructions/reviewer.md) under **Instructions → Reviewer**.

- **Expanded (default):** Protect secrets and enable all Reviewer checks, including caller and test inspection, correctness and security, reassessing findings, fix-only reviews, generated artifacts and non-text changes. **Check for dead code** flags code the changes leave unused or unreachable, even in unchanged files. Cleanup alone is a low-severity finding.
- **Minimal:** Keep **Security → Protect secrets** and just the first four Reviewer checks: **Check for regressions**, **Trace failure paths**, **Require concrete evidence** and **Exclude unrelated issues**.

After updating Pi Context, run `/reload` to pick up bundled presets and their rules together in the current session. Saved assignments and updated bundled presets and rules take effect on the next agent launch without a reload. If the session’s loaded code can’t read the updated files, the launch stops before starting a child and asks for `/reload`. A child whose resolved preset still differs is rejected; reload the parent and retry. To keep a rule off across wording changes, disable it in **Instructions** rather than excluding its exact text in **Startup**.

Bundles are read-only templates, not assignable presets. **Enter** on **+ Create copy** starts a linked draft. Review the instructions before confirming. Press **a** for these actions:

- **View** opens the template without creating a copy.
- **Customize** starts the same linked draft as **Enter**. Name it, edit it, press **Ctrl+S** and assign it to a model. For example, changing the Codemode limit and disabling one rule leaves all other settings, including new rules, linked to Minimal.
- **Duplicate** makes an independent copy of the current settings. Existing local presets stay independent. Duplicating or exporting a linked preset uses its effective settings, not the link.

Each linked preset appears under its template with its override count. **Independent** presets do not follow a template, even if their names match. **✓ Active** marks the preset in use. Press **p** to see overrides or **a → Reset to inherited** to remove one, then **Ctrl+S**. Rules (including variant choices), tool descriptions, extension switches and exact startup exclusions are tracked individually. Choosing **Pi default** for Codemode overrides the bundle limit; resetting it follows the bundle again.

After a package update, new or changed automation rules and bundled global AGENTS.md replacements requiring confirmation stay off in linked presets. The Presets list shows the pending count beside each affected copy, e.g. **⚠ 2 updates** or **⚠ 2** on narrow screens. Use **a → Review updates** to enable them or keep them off, then **Ctrl+S** to clear the badge. Cancelling leaves them pending. The settings file stores the bundle ID, overrides, consent fingerprints and local metadata, not a copy of the bundle.

Older direct assignments (`bundledModels`) appear as linked copies with zero overrides, named after the bundle ID (for example, `reviewer`, or `reviewer (2)` if that name is taken). Reading the catalog does not rewrite settings. The next preset or assignment save stores these copies with their existing assignments and current automation; subsequent changes follow the same review rules as other linked presets.

To share changes, save a local preset and choose **a → Export preset**. Enter a new `.json` path relative to the working directory or an absolute path. Existing files are never overwritten. **Review the JSON before committing:** exclusions and overrides include unredacted text. The export omits model assignments, rule history, personal instruction selections and unsupported local sources. It reports omitted settings before writing.

Built-in overrides keep their source IDs. User extensions under the agent directory’s `extensions/`, `npm/node_modules/` and `git/` use `agent:` paths. Pi documentation exclusions use `${PI_PACKAGE}` for the running installation. Exclusions are exported only for tool declarations, `tools`, `docs` and `rules` sections, and exact stock preamble, model and Pinote proposal text. To update Minimal, review the diff, replace `presets/minimal.json` and run `npm test`. To ship another preset, also register its filename stem in `bundleIds` in `src/instructions.ts`. Project JSON is never auto-loaded.

### Startup preview and exclusions

Default shows no savings in the footer. To exclude content, create or edit a named preset, save it and assign it to the model.

The total estimates remaining text and serialized declarations at roughly four characters per token, not billed usage. Each bar is relative to the largest top-level source. Parent totals include descendants and markup. Tool declarations are grouped by their current registered source (matched by name, not historical provenance). Space on a tool group changes exact exclusions for the listed declarations, **not** whether the extension loads.

The source/section tree shows initial system instructions, tool declarations, and extension-message text before the first user message—not conversation history. An unmarked branch is included. **Partial** means some descendants are excluded. **Excluded** marks an explicit exclusion; **Inherited** means a parent is excluded. Parent exclusions cover descendants; enable the parent before changing an inherited exclusion. Tool declarations are selectable only as whole tools; their schemas are read-only. Fenced code blocks, including those opened on a list marker line, and indented examples do not create heading or source boundaries. If an unterminated fence contains source tags, or a fence crosses file-closing/opening tags, the range is labeled **Unsplit context (ambiguous source delimiters)**: it can be read or excluded as a whole, but granular exclusions are not applied to guessed file boundaries.

- Highlight a branch to preview its text, including excluded content. For tools with description overrides, the preview shows the replacement. **p** switches between the side and bottom previews.
- **Enter** expands/collapses a branch, or reads a leaf. **→** opens a branch or moves into it; **←** collapses it or moves to its parent. Configured Pi tree-fold keys also work.
- **Space** on a named preset disables/restores the selected branch. Restoring a parent preserves its individually disabled descendants.
- **v** reads the full original branch, with its source and breadcrumb. **Tab** switches between original text and normalized YAML. Both are read-only views of the selected source, **including disabled text**, not the filtered request.
- In the reader, use the configured selection/page keys to scroll, **Home/End** to jump, and **Esc** to return to the same tree selection. Escape from the tree returns to Presets.

Default always opens on the live baseline. After the first request, press **a** on Default’s Startup tab to inspect the **Captured snapshot**. Press **a** or **Esc** to return. The snapshot records the prefix before the first user message and can include a different preset’s instructions. It does not set the baseline.

Default’s expansion state persists in the active session branch across `/reload`, resume, and forks. Named preset exclusions apply on each normal model call, including tool follow-ups and later system patches. Filtering does not rewrite stored history or affect later chat messages, tool results or images. Source scope, exact text and duplicate occurrence/count must match; changed or ambiguous branches remain enabled. A quoted `project_instructions` wrapper in an extension message belongs to that message, not the file. Repeated sections of the same name or files with the same path share a duplicate count, so adding or removing a copy invalidates exclusions for duplicated text.

**Upgrading:** Legacy top-level `disabled` entries in `$PI_CODING_AGENT_DIR/context-settings.json` (normally `~/.pi/agent/context-settings.json`) and session exclusions are ignored, not applied to new presets. To reuse old exclusions, copy them into a named preset’s `disabled` array. To restore automatic instruction matching, select **Match model** in that preset. Existing named presets keep their settings.

On a named preset, press **a** for the following actions:

**Analyse disabled lines** flags exclusions that no longer match the projected startup and prints loaded file paths and matching line numbers, symlink targets, changed-file warnings, tool provenance, and generated-file source headers where available. Built-in, CLI, and extension-generated text may have no exposed file origin; the report says so rather than naming an instruction file that happens to contain the same text. It is a display-only session entry.

**Ask model to edit source files** sends disabled text back as quoted evidence in a confirmed user request. Confirming closes the menu and discards unsaved changes. It asks the model to verify sources, edit authoritative files rather than generated outputs, regenerate and validate, and ask about ambiguous origins. The extension itself does not edit instruction files. Reload or a new session may be necessary after those edits.

#### Extension prompt previews

Loaded extensions can preview rule bullets and custom system sections before the first request. For example, pi-child 0.42.0+ appears under **Prompt context** and as **pi-child · child_cli** in Startup. Its CLI path is a placeholder until the first run. Previews count toward estimates and appear in YAML exports, never in requests or captured snapshots. Exclusions still require exact text: a placeholder won't match a real session path. To omit an extension, disable it under **Extensions**.

Any extension can request a preview on Pi’s event bus. To contribute a rule that becomes a section under a custom prompt, listen from your extension entry point:

```js
import { fileURLToPath } from "node:url";

pi.events.on("system-prompt:preview-v1", ({ selectedTools, customPrompt, reply }) => {
  if (!selectedTools.includes("bash")) return;
  const path = fileURLToPath(import.meta.url);
  if (customPrompt) reply({ path, section: "my_cli", content: guidance() });
  else reply({ path, promptGuidelines: [guidance()] });
});
```

Reply synchronously with single-line `promptGuidelines` (without bullets) or a unique section name and its unwrapped text. `customPrompt` is a boolean; Pi omits guidelines for custom prompts. Forced prompts skip preview entirely. Use the same guidance as your `before_agent_start` hook, without starting services or changing state. The event can fire repeatedly for different presets. `selectedTools` includes active tools hidden from declarations. Pi-context filters replies by extension path and doesn't replay request hooks. Use **Capture** for the actual request.

### Tool description overrides

In a local preset’s **Startup** tab, **Compact tool parameters** shortens parameter descriptions on outgoing Read, Bash, Edit and Write declarations. Only bundled Minimal enables it by default. Linked copies inherit the setting unless overridden. A tool must match Pi’s built-in source and a known stock schema exactly; custom or changed schemas pass through. The toggle is independent of top-level description edits and never changes field types, required fields or validation.

**Tool override** (shortened to **Tool edit** or **Tool** when space is tight) marks a preset with a changed tool or parameter description in the current projection. This is separate from the number of local overrides on a linked preset. **Override** marks affected tool groups and tools. The startup table and Startup tab show the estimated token change beside the badge when space permits. Group changes compare the same included tools, so exclusions don’t count as description savings. Highlight a collapsed Startup group to preview replacements. **v** still shows the originals. In a preset’s Extensions tab, the badge refers to Startup; live token counts still describe the registered tools.

In a named preset’s **Startup** tab, expand a tool group, select an included tool and press **e**. Edit the description the model sees without changing the tool’s parameters, grammar or execution. **Tab** switches between editing and scrolling the original (one pane at a time below 80 columns). The estimates update as you type.

- **Enter** inserts a line. **F3** clears the editor. **F4** restores the registered description, removing the override when saved.
- **Ctrl+Enter** or **F2** applies the edit to the draft. **Ctrl+S** saves the entire preset. **Esc** cancels the current edit.
- **Override** marks edited tools. The preview shows the replacement; **v** still reads the original declaration. Restoring an excluded tool retains its override.

Top-level description overrides are stored in `context-settings.json` by tool name and registered source path. They apply after exact exclusions on normal requests, including tool follow-ups. Pi’s appended Codemode return hints and older inline nested tool catalog are preserved. Other dynamically rewritten descriptions, tool listings in the prompt and tool discovery results are not replaced. Projected counts use the registered declarations, not provider-specific metadata. Review overrides after tool updates: the same name and path keep the replacement even when the registered documentation changes.

### Instructions

**Bundled rules** are off by default. Edit a named preset, open **Instructions** and press **Enter** to expand a [group](instructions/): Development, Reasoning, Communication, Verification, Git, Environment, [Security](instructions/security.md), Delegation, [Worker](instructions/worker.md), [Reviewer](instructions/reviewer.md) or [Manager](instructions/manager.md). Highlight a rule to preview it beside or below the list, or press **v** for the full text. The token estimate is for the entire row, even when off; the preset total reflects your selections. Enabling automatic merges, pushes, or version bumps asks for confirmation.

**New** rules are disabled. Press **Enter** or **Space** on a **New** rule to mark it **Off** without enabling it. Press again to enable it. Reading or previewing a rule leaves it **New**. **Ctrl+S** saves your choices per preset.

Groups show how many rules are **New**. **Space** on a group skips those rules and enables the rest, or disables the rest if they are all on. When every rule is **New**, the group has no toggle.

For rules with variants, **Enter** or **Space** cycles through the choices and back to **Off**. For example, [Git → Merge PRs](instructions/git.md) cycles **Never → Explicit approval → Automatic after review and CI → Off**. The preview shows all numbered choices with the selected one in bold. If the instructions don't fit, it shows the choice names instead. Press **v** for the full text. Only the selected text is added to the prompt. Enabling a group keeps existing selections and uses the first variant for **Off** rules. The token estimate uses that first variant when disabled.

| Rule | Choices, in cycle order (then Off) |
| --- | --- |
| Development → Draft creation | From scratch · Reuse when appropriate |
| Communication → Decision autonomy | Ask first · Decide reversible details |
| Git → Feature worktrees | Always · Non-trivial changes |
| Git → Independent review | Before commit · Review loop · Before push |
| Git → Local merge | Explicit approval · Automatic after review |
| Git → Push and PR | Explicit approval · Automatic after review |
| Git → Versioning | Suggest bump · Ask before bumping · Automatic when needed |
| Worker → Report results | Implementation · Light tasks |

Enabling the Git group from Off does not enable automation. Only the automatic choices prompt for confirmation when selected. Choose **Turn rule off** in that prompt to skip automation, or **Cancel** to keep the current choice. In the bundled Markdown, `id:@rule` preserves the saved ID for that choice.

**Review loop** replaces **After commit** under the same ID. [Pi Review](https://github.com/kvidzibo/pi-review) reviews committed changes. Fix blocking findings, verify and commit the fixes even when `rereview` is false. Repeat only when required and stop if blocked. **Bundled · Minimal** uses this loop before automatic local merges and pushes. Merging PRs still requires explicit approval. Linked copies need **Review updates** to re-enable the changed automation.

**Protect the default branch** now only prohibits direct pushes. Bundled Minimal and presets with the old combined rule keep both direct-push protection and **Explicit approval**. If you cycle back to the original policy before saving, an existing exclusion for the combined rule or section takes precedence over temporary exclusions. Saving a changed policy makes the rules independent. Turning **Merge PRs** off adds no merge instruction; it does not remove restrictions from other sources.

Bundled rules work with any model, even without a global AGENTS.md. They supplement rule files and global instructions rather than replacing them. To use just a few rules instead of a full global profile, set **Global AGENTS.md** to **Off** and enable the rules you want. Project instructions stay in place.

On a named preset, **Additional rule files** can match the model automatically, use selected files, or use none. Space on a rule file selects or excludes it, switching to an explicit list. **Global AGENTS.md** can match automatically, keep the original, be turned off, or use a specific file. Only a global file that Pi loaded can be replaced or removed. User filenames refer to the shared trusted folders; [edits to their contents](#rule-file-updates) don’t change open sessions right away. Disable the standalone pi-model-rules extension before using these overrides.

**Global AGENTS.md** also offers two profiles based on [pi-model-rules](https://github.com/kvidzibo/pi-model-rules/tree/ce76b8a2e8824e372600171949dcc18d44762a14/examples). They never participate in **Match model** and require no files in your replacements folder. Both replace the entire global file in memory. Press **v** on the selected row to review the instructions before saving.

- [Bundled · GPT-6.3 Astra](instructions/global/gpt-6.3-astra.md) includes automatic push and PR creation after review. It differs from the linked upstream profile in two ways: it requires a `Suggested: <answer>` recommendation for every choice, just like [Communication → Number questions and recommend options](instructions/communication.md), and allows PR merges only with explicit user approval. Direct pushes to the default branch remain prohibited.
- [Bundled · Delegation only](instructions/global/delegation.md) contains rules for the `delegate` tool with `recon` and `implement` roles. To keep your global instructions, use the **Delegation** group instead.

Named presets read their selected Markdown profiles from the agent directory, including in non-interactive runs. Put one `- ` or `* ` bullet per rule in `model-rules/`. Indented continuations join the preceding rule. With **Match model**, filenames match the model ID, with `*` as a wildcard; use `__` for a slash to match provider/ID. For example, `gpt-*.md` applies across providers and `openai__gpt-*.md` is provider-specific. All matching rules are combined least specific first. Invalid matching rules are reported, not partially applied. Custom prompts get a separate `model_rules` section. A forced prompt takes precedence.

With **Match model** for global instructions, the most specific matching Markdown file in `model-agents/` replaces **only the loaded global AGENTS.md** in memory. A missing global file is not added, and project instructions remain unchanged. On Default, Enter on either folder accepts an absolute or `~/` path; blank resets that folder. Changes to the other folder from another session are kept; if the same folder changed, saving fails so you can check the new path. Only point these at trusted directories: their contents become instructions.

#### Rule-file updates

Changing the system prompt makes the provider rewrite its cached conversation. An open session therefore keeps its current rule files and AGENTS.md replacement when you edit, add or remove them, or change their folders. From the next prompt, the footer shows **⚠ /reload · rule update pending**.

The update applies on the first prompt after:

- `/reload`, or reopening the session
- compaction, unless the model has already replied since. If compaction happens in the middle of a run, the update stays pending
- switching to another model
- changing the active preset’s rule or global instruction choices

New sessions and child launches always use the files on disk. Previews and token estimates also show those, not the rules an open session is keeping. Pi itself reads the original AGENTS.md files only at startup and on `/reload`.

### Extensions

**Named presets** filter whole extensions, including their commands and hooks. Open a saved preset’s **Extensions** tab:

- **Denylist** (default): press **Space** to exclude individual user extensions. New extensions follow Pi settings.
- **Allowlist** (0.37.0+): press **a → Use allowlist** to keep the currently enabled user extensions and built-ins, minus existing exclusions. Press **Space** to remove or add entries. Newly discovered extensions stay off. Keep your provider and any required guards. Pi-context itself stays on, even with an empty list.
- **a → Use denylist** converts currently excluded user extensions to exclusions. Built-ins and new extensions follow Pi settings again. Switching modes replaces the saved list with the current selection, not unavailable entries.

Press **Ctrl+S** to save. **Presets → Apply extension changes** reloads the active preset in this session only. Apply again after switching presets or returning to Default if prompted. Neither mode enables globally disabled extensions. An allowlist also excludes discovered project extensions. It covers built-in extensions such as Codemode and MCP, not core tools such as Bash and Edit. Use **Launch tools** for those on a planned launch, or Pi’s `--tools` directly.

In a saved preset, `allowedExtensions` holds resolved paths and `builtin:` IDs; `disabledExtensions` must be empty. Omitting `allowedExtensions` selects denylist mode. A linked copy overrides the whole allowlist, not individual entries. Portable export drops unsupported local paths but keeps the allowlist active. Allowlists are preset-only: **Apply extension settings globally** is for denylists.

Pi loads extensions **before** the model is available to pi-context. A fresh start or ordinary `/reload` uses Pi's configured extensions first. Until you apply a pending reload, those hooks can run and their tools remain available. A reload cannot undo earlier side effects. The footer indicates pending changes. This is an interactive workflow, not a security boundary. Pi has no public per-reload filter: the adapter temporarily wraps the default resource loader in the reload's async context and filters its package resolver. Custom loaders, changes to Pi internals or explicit `-e` paths can prevent filtering. Check the loaded extensions and the pending indicator.

**Apply globally** when you want the exclusions to take effect before extensions initialize on a normal `pi` launch. In **Presets**, highlight a saved preset with disabled extensions, press **a → Apply extension settings globally**, review the paths and confirm. This adds exact exclusions to Pi's user `settings.json` for enabled user extensions only. It skips missing paths, pi-context itself and extensions already off in Pi. It does not change model assignments or copy other preset settings. Run `/reload` to update an existing session.

This is a one-time change for **all models and projects**, not a link to the preset. Editing, switching or deleting the preset will not undo it. To reverse it, highlight any preset (including Default) and press **a → Restore previous extension settings**. Review the paths and confirm. Pi-context keeps one undo record (`piContextExtensionUndo`) in the same file and removes only the exclusions it added. Restore before applying another preset globally. Project settings and explicit `-e` paths can still load extensions separately.

**Default** retains the global extension manager. The **Live tokens** column estimates currently active declaration sizes, not the projected cost after reload. Expand a source to distinguish declared tools from tools that are not declared. A dash means no known active definition, not zero cost. Tool schemas are read-only. The tab also lists discovered user extensions, including disabled ones. Space on a writable extension asks for confirmation before updating the user-level Pi filters; run `/reload` to apply. Project, temporary and built-in entries are read-only. The manager excludes itself. Pi resolves the proposed settings in memory before saving. If a change would affect other resources it is rejected without writing; use `pi config` for more complex filters.

### Agent presets

Launchers select a saved local preset **by name**. With pi-context 0.36.0+ and a compatible launcher, choose a preset under **/pi-child → Pi Context** or **/pi-review → Pi Context**. The launcher saves `contextPreset` in its own settings. **Default** follows the exact model assignment, if any. Named selections override the model for that worker only. Customize or duplicate a bundled template before selecting it.

**Breaking change in 0.36.0:** Update Pi Context and your launchers together, then reload them before starting workers. Older launchers cannot request a plan and may run without filtering. Reselect each saved preset in its launcher. Old agent assignments no longer apply; without a selection, the launcher uses **Default**. The next explicit preset save drops obsolete `/agent/…` keys, keeping local copies and model assignments. Reading settings does not rewrite them.

Renaming or deleting a preset does not rewrite external settings: reselect it in the launcher before retrying. A missing name is an error, not permission to fall back.

Worker does not disable extensions by default: provider requirements and installation paths vary. For a leaner worker, highlight **Bundled · Worker**, press **a → Customize**, name the copy and open **Extensions**. Keep the child's provider (e.g. pi-claude-bridge) and branch guard. Disable parent-only tools such as review, task tracking, delegation and interactive browser or UI extensions. Press **Ctrl+S**, then select the copy in **/pi-child → Pi Context**. This leaves the parent's extensions unchanged.

Enable pi-context as a user extension in the child. With an allowlist or nonempty denylist, the launcher uses `--no-extensions` and explicit `-e` paths **before any worker extension runs**. The list includes pi-context and only enabled user extensions and built-ins permitted by the preset. If a launch is also provider-only, both restrictions apply. Project extensions and project extension overrides are not included, even in trusted folders: passing a project path as `-e` would bypass Pi's trust check. Keep any required provider enabled at user scope. If Pi needs to install a user package, resolve it with a normal Pi startup before retrying the filtered launch. Filtered launch plans and exports pass resolved entry paths, so repointing a discovery symlink after planning does not redirect the load. This does not freeze file contents. The launcher retains its own guard. Without a filter, normal Pi discovery applies unless the preset restricts launches to providers, as Reviewer does below. Neither path writes Pi settings.

#### Dedicated pi-review preset

With pi-context enabled, open **/pi-context → Presets**, press **Enter** on **Bundled · Reviewer**, confirm and name the copy `reviewer`. Press **Ctrl+S**, then select `reviewer` in **/pi-review → Pi Context**. If you already have a Reviewer copy, select it directly.

Pi-review resolves a fresh launch plan for each attempt, including fallback models. It decides whether to replace its default checks based on the explicit selection, isolation, preset tags and enabled instructions. **Bundled · Reviewer** opts in via the `replace-review-methodology` tag. Use **Instructions** to customize the checks. Safety, tool use and reporting stay with pi-review. Older independent copies without the tag keep the default checks. To opt in, make a new copy of the template and select it.

**Bundled · Reviewer** is provider-only (`"launchExtensions": "providers"`). Alongside its review tools, the worker loads only pi-context and the extensions needed for that attempt’s provider. Built-in providers need no mapping. For extension-backed providers, open **/pi-review → Edit raw JSON** and add `providerExtensions` to the existing `review.json`:

```json
{
  "providerExtensions": ["claude-bridge=/absolute/path/to/pi-claude-bridge/index.ts"]
}
```

Use the provider ID before the first `/` in `provider/model` and the absolute path to a trusted extension enabled in Pi’s user settings. Add another entry for a fallback provider if needed. Pi-context selects only matching paths and rejects project-only extensions or paths excluded by the preset.

#### Launch tools

In **Presets**, edit a saved copy and open **Startup → Launch tools**. Enter distinct core names separated by commas (e.g. `read,bash`), or leave blank to use Pi defaults. Save with **Ctrl+S**. The [launch CLI](#launch-cli) passes this selection as Pi’s `--tools` on the next launch. This replaces the normal tool selection and can also hide extension tools; it does not unload extensions, disable MCP or sandbox Bash. It doesn't change the current session or ordinary `pi` startup. Other launchers can keep their own tool policy.

#### Launch CLI

Run `pi-context --help`, or add `--help` after `export`, `launch` or `package`, to list the options.

To inspect a launch without a running parent, run `pi-context launch --preset "My worker" --model provider/id` in the worker directory. If the executable isn’t on PATH, use `node /absolute/path/to/pi-context/bin/pi-context.js` instead of `pi-context`. The usual npm package directory is `~/.pi/agent/npm/node_modules/@kvidzibo/pi-context`.

Use the worker’s `PI_CODING_AGENT_DIR`. For both launch and export, an explicit `PI_PACKAGE_DIR` (Pi SDK package root) wins. Otherwise the CLI reads the current release from `PI_MANAGED_INSTALL_ROOT` or the managed `pi` on PATH, independently of the worker’s settings directory. With no managed install it uses pi-context’s installed peers. Pass `--model` explicitly for model matching and provider selection. The CLI no longer infers a model from the launching extension's environment.

For a provider-only preset with a known model, pass `--provider-extension PROVIDER=/absolute/path/to/entrypoint` once per required user extension.

Stdout is a single JSON object. Append its `args` array to Pi's command line and merge its `env` strings into the child environment. Never evaluate the output as shell code. Assigned presets include a verifier extension: it keeps the preset and fingerprint in the Pi process across reloads, removing both from the environment so ordinary workers don’t inherit them. If the preset changed or pi-context did not load, it stops input before model dispatch. Default uses normal discovery. On nonzero exit, report stderr and do not launch. The command reads saved settings, not an open editor draft.

#### In-process integration

Enable pi-context in the parent. On `pi.events`, the listener calls `reply` synchronously with a promise. No reply means the API is unavailable. Propagate errors; never retry a failed named launch unfiltered.

- **List**: emit `pi-context:presets-v1` with `{ reply }`. The promise resolves to `["Default", ...savedLocalNames]`. Store the selected name in your extension, not in the shared catalog.
- **Plan**: emit `pi-context:launch-v2` with `{ preset, model, cwd, reply }` (exact name, `provider/id`, absolute worker directory). Optionally include `providerExtensions` as an array of the same `PROVIDER=PATH` strings as the CLI. The promise resolves to a plan or, only for **Default** without a matching model assignment, `undefined`.
- **Launch**: clear inherited `PI_CONTEXT_PRESET` and `PI_CONTEXT_FINGERPRINT`. For a plan, set these to the requested name and `plan.fingerprint` on the worker only. If `plan.extensions` is present, pass `--no-extensions` and one `-e` per listed path before startup. A name without a launch fingerprint is ignored. To honor optional `plan.launchTools`, pass `--tools` and `plan.launchTools.join(",")`. Never expand a launcher’s own tool restrictions.
- **Verify**: before accepting input, emit `pi-context:active-v1` with `{ reply }` in the worker and require a synchronous string matching the fingerprint. Stop on missing or changed presets.

Plans also expose optional `launchExtensions: "providers"`, opaque `tags` and `ruleIds` (bundled choices excluding potentially hidden rules). These describe the preset, not proof of final prompt delivery.

### Request capture

**File format** defaults to **Normalized YAML** and cycles through YAML and JSON. The output directory defaults to a unique temporary path. Relative paths resolve from the working directory; `~` is supported. Missing directories are created with mode `0700`. Existing directory permissions are unchanged. Esc cancels directory editing.

Choosing a format or directory does not enable capture. Choose **Start recording** to save each future provider request, including tool follow-ups. **Stop recording** pauses saving. Capture settings are session-local and reset on session switch or `/reload`: capture off, Normalized YAML output, and a new temporary path. Named presets and Default’s expansion state are retained. Nothing is saved retroactively.

While capture is on, a bar below the editor shows `● capture`, the number of files saved since it was turned on, the output directory, and `open in <editor command>`. Narrow terminals drop the path, then the count. In fullscreen mode, click the capture text to stop capture and remove the bar, or click the open label to open the directory. Regular mode leaves the mouse to the terminal: use **Recording** and **Open folder** on the Capture tab instead.

**Editor command** is a shell command run in Pi's shell (bash where available; the `shellPath` setting applies), from the session's working directory, with the output directory as its last argument, for example `code` or `code -n`. It runs detached without a terminal, so use a graphical editor or a command that opens its own window. It is saved in `context-settings.json` alongside named presets and applies to all sessions; a failure to start or a non-zero exit is reported.

Some providers, such as SDK bridges, expose no request payload. For those, capture saves a `transcript` file instead of a `request` file: Pi's own transcript (system prompt, tool declarations and messages) before provider conversion, with `source: context_with_system`. It is not the provider's request body, and can include entries Pi never sends to the model, such as `!!` shell output.

At each turn's end, a display-only transcript entry lists saved paths. These entries never enter model context. Write errors are reported without blocking requests or claiming success.

### Context change log

To see when a model’s instructions or tools changed, read the numbered JSON files in `$PI_CODING_AGENT_DIR/context-log/` (normally `~/.pi/agent/context-log/`). Logging is automatic in every mode. Each model, preset and mode combination has its own folder. Pi-review workers also split history by the review type supplied at launch (`variant`: `review:code` or `review:files`). Each type starts with its own baseline, so switching between them is not a change.

A file is added when a session’s first request differs from the latest file, or when its context changes later, whatever the cause: preset edits, rule files, the global AGENTS.md, extensions or Pi updates. A session already running with older context adds nothing until its own context changes.

Each file has the time, model, preset, mode, session ID, working directory, the full `context`, and `changes`: the added and removed lines per prompt section or tool. `event` is `first` for a new combination, then `changed`. A changed part with no added or removed lines was reordered or differs only in blank lines. `part order` lists sections or tools that moved relative to each other. To list changes for one model:

```bash
jq -r 'select(.model == "provider/id" and .event == "changed") | [.time, .preset, .variant, .session, ([.changes[].part] | join(", "))] | @tsv' ~/.pi/agent/context-log/*/*.json | sort
```

The log reflects context after preset exclusions and description overrides. It leaves out conversation and extension messages, project instruction files outside the agent directory, working directories, names directly inside the temporary directory (shown as `/tmp/*`) and launch time budgets, since these vary without the setup changing. A prompt forced by another extension is logged as is, including any project text it contains. If another extension rewrites the project instructions section, or a prompt containing them arrives as plain text, that part is omitted. Changes made by extensions loaded after pi-context are not visible.

### Output formats

File names start with the local date and time, such as `20261128-184558-123-request-1a2b3c4d.normalized.yml`, so sorting by name follows local time.

- **JSON** (`.json`): pretty-printed provider request data.
- **YAML** (`.yml`): the same data, with literal blocks for multiline strings where possible. This is a readable serialization, not the original JSON wire format.
- **Normalized YAML** (`.normalized.yml`): a labeled, transformed reading view. Paired standalone tags become ordered sections with attributes and content. Embedded JSON objects/arrays become structures, including nested encoded JSON. Markdown headings, paragraphs, lists, and separators become ordered blocks; list nesting and numbering are retained.

Normalization is conservative, not a general document converter. Inline syntax, code, blockquotes, HTML comments, malformed tags, and invalid/duplicate-key JSON remain literal. Tags and JSON inside lists stay within their items. Blank prose lines are omitted; code whitespace and original empty JSON fields are preserved. Quoted attributes are not entity-decoded. Parsing stops at 64 nested levels. Use JSON or YAML when original values matter.

## Privacy and limitations

- Files contain **unredacted** requests: prompts, tool output, secrets in context, and embedded images may be included. Files use mode `0600` and unique names. They are not automatically removed or size-limited; delete them when finished.
- The startup snapshot and exclusions contain **unredacted** instructions and tool declarations. The snapshot is stored in session entries; presets and legacy exclusions contain the excluded text. Treat both as sensitive. Full captured requests are not retained in memory after saving; while capture is on, a copy of the current call's transcript is held until its request or the turn's end.
- The context change log contains **unredacted** instruction and tool text. Files use mode `0600`. It is not size-limited; delete `context-log/` to reset it.
- Exclusions are not a security boundary or a tool-execution permission system. They cannot erase prior requests, assistant recollections, provider-owned prompts, or text repeated in conversation. Compaction and other auxiliary model calls are outside the normal request hook.
- The captured payload is the request body at this hook, not HTTP headers or proof of delivery. Later extensions can modify it; load this extension after request-transforming extensions for the closest view. SDK/provider transformations and remote prompt processing are outside its scope.
- Retries appear separately only when the provider invokes the hook again. Separate delegate processes need their own loaded extension; this package does not aggregate them.
- The settings menu requires interactive TUI mode. Context changes are allowed only while idle. Load after extensions that change prompts: later hooks can reintroduce text. Unsupported or malformed prompt markup remains literal; normalization never replaces the original request text.

## Develop and validate

```bash
npm ci --ignore-scripts
pi -e ./index.ts
npm run check
dbus-run-session -- xvfb-run -a npm test
npm pack --dry-run
```

The test wrapper requires `dbus-run-session`, `xvfb-run`, and `xauth`. Tests make no model requests.

## Publishing

Package: `@kvidzibo/pi-context`. The initial public release is **0.3.0**.

One-time bootstrap after review: run `npm login` and `npm publish --ignore-scripts` for the first release. In npm package settings, add a GitHub Actions trusted publisher: owner **kvidzibo**, repository **pi-context**, workflow **publish.yml**, no environment. Allow direct `npm publish`. CI uses OIDC, not an npm token secret.

Later releases bump `package.json` and `package-lock.json` together in a PR. Every push to `main` runs tests on Node 22.19 and 24, then publishes new stable versions publicly with provenance. Existing versions are skipped; registry lookup failures stop publishing. No release tag is needed. Pull requests run the same checks without publishing.

## License

[MIT](LICENSE).
