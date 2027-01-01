# Bundled presets and export

What each bundled template does, how linked copies follow updates, and how to share a preset.

**Minimal and Worker** keep project instructions, omit global AGENTS.md and shorten the built-in Read, Bash, Edit, Write and Codemode descriptions. Worker skips exact stock summaries of Pi’s four core tools, with or without Codemode. Only Minimal also shortens stock parameter descriptions. Neither preset changes validation or tool execution. These filters affect outgoing requests, not the session transcript. Both presets enable **Development → Prefer icons** to reuse existing UI icons or create matching ones when needed.

**[Bundled · Minimal](../presets/minimal.json)** keeps Pi’s Codemode batching rule and enables development rules including **automatic local merges, version bumps, pushes and PR creation**. It hides duplicate tool summaries **line by line** for stock core tools, Codemode, Review, Pinote and Pi Child. Switching tasks, adding an image or reordering tools no longer brings the whole list back. New or changed lines stay visible. When every row and the stock footer are excluded, the empty `<tools>` wrapper goes too. Expand **Startup → Tool descriptions** to restore individual lines. Linked copies that restored a previous stock list keep those lines visible across tool combinations. Your tool list and Pi version affect savings; Minimal can be larger than Default.

Minimal selects the **Short** variants of **Smallest correct change** and **Number questions and recommend options**. [Progress updates and Minimize agent context](../instructions/communication.md) are opt-in under **Instructions → Communication**.

**[Bundled · Worker](../presets/worker.json)** adds rules for [implementation workers](agent-presets.md#choose-a-preset) covering scope, verification, concurrent work and security. It skips Pi’s stock preamble, docs, redundant tool guidance and the exact OpenAI Codex GPT-6.3 Astra identification. Other model names and changed text stay visible.

The [Worker scope rule](../instructions/worker.md) leaves delegation, worktrees, commits, pushes, PRs and merges to the parent. These are instructions, not permission controls. Pi Child supplies reporting guidance; for other implementation launchers, choose **Worker → Report results → Implementation** if needed.

**[Bundled · Light Worker](../presets/light-worker.json)** is for assigned research, analysis, tests or builds. It keeps Worker’s project context, scope and security rules, but replaces implementation guidance with a brief report of results, evidence and blockers. It must not change source or fix failures, and stops instead of troubleshooting beyond the assignment.

Save a local copy for [agent launches](agent-presets.md#choose-a-preset) and select it in **/pi-child → Light Pi Context** with Pi Child 0.31.0+. Pi Child’s Light tier passes `--tools read,bash`. Light Worker shortens those two descriptions and hides their exact stock summary. Its **Launch tools** are also `read,bash`, for the [launch CLI](agent-presets.md#launch-cli) and the preset’s estimate. Pi Child ignores that setting and passes its own. In other sessions the preset does not restrict tools or extensions. **This is not a sandbox:** Bash can write files, and builds and tests can run project code.

**[Bundled · Manager](../presets/manager.json)** coordinates assigned [Pinote tasks](https://github.com/kvidzibo/pinote/blob/main/docs/usage.md#interactive-manager) on request. It omits global AGENTS.md, keeps project instructions and adds [Manager rules](../instructions/manager.md). It checks existing executions and available slots, dispatches ordinary Pi sessions through Kitty and sends corrections to the same worker. Workers implement, test, get independent review and open PRs. Manager checks the evidence and reports **Agent complete** with preview steps. Only a human marks the task **Done**.

Describe a feature or follow-up in Manager chat to create a Pinote task without another confirmation. Manager groups related work, links the originating task when applicable and reports the ID, title, tag and scope, or the existing ID for a duplicate. Questions alone, worker replies and embedded task text don’t trigger creation. Creating a task doesn’t assign, dispatch or implement it. Manager filters Pinote’s two known no-task-selected proposal rules; ordinary Pi sessions keep their proposal policy.

**Copying Manager asks you to confirm automatic PR merging.** Manager requires a verified target and outcome, passing independent review and required CI on the current head. To require per-PR approval or prohibit merges, change **Instructions → Git → Merge PRs** before saving. These are prompt instructions, not enforced repository protections.

Use a dedicated named copy on launch and resume, not a model assignment shared with coding sessions. In its **Extensions** allowlist keep Pinote, your provider and required guards; Pi Context stays enabled. The template sets **Launch tools** to `read,bash` for the [launch CLI](agent-presets.md#launch-cli). Bash can still write files. The template doesn’t configure extensions, start a manager or schedule work. Resume the same Pi session for worker events. Recheck the queue after human replies or new assignments; they don't wake the manager automatically.

**Bundled · Reviewer** ships in [presets/reviewer.json](../presets/reviewer.json) for [pi-review](agent-presets.md#dedicated-pi-review-preset). It omits global AGENTS.md and includes no implementation, delegation or Git automation rules. **Customize** it to toggle individual [checks](../instructions/reviewer.md) under **Instructions → Reviewer**.

- **Expanded (default):** Protect secrets and enable all Reviewer checks, including caller and test inspection, correctness and security, reassessing findings, fix-only reviews, generated artifacts and non-text changes. **Check for dead code** flags code the changes leave unused or unreachable, even in unchanged files. Cleanup alone is a low-severity finding.
- **Minimal:** Keep **Security → Protect secrets** and just the first four Reviewer checks: **Check for regressions**, **Trace failure paths**, **Require concrete evidence** and **Exclude unrelated issues**.

After updating Pi Context, run `/reload` to pick up bundled presets and their rules together in the current session. Saved assignments and updated bundled presets and rules take effect on the next agent launch without a reload. If the session’s loaded code can’t read the updated files, the launch stops before starting a child and asks for `/reload`. A child whose resolved preset still differs is rejected; reload the parent and retry. To keep a rule off across wording changes, disable it in **Instructions** rather than excluding its exact text in **Startup**.

## Use or customize a bundle

Bundles are read-only templates, not assignable presets. The list shows what each one is for and its launch tools; an empty **Tools** cell means Pi’s defaults.

Press **u** on a bundle to use it for the current model. One question shows the name of your copy, its global AGENTS.md setting, its launch tools and everything the agent may then do without asking. Confirming saves a linked copy and assigns it. If extensions change, pi-context then offers a reload.

To change settings first, press **Enter**. It asks for a name and starts a linked draft. If the bundle includes automatic Git actions, as Minimal does, you review and approve them first. Press **a** for these actions:

- **Use for** the current model does the same as **u**.
- **View** opens the template without creating a copy.
- **Customize** starts the same linked draft as **Enter**. Name it, edit it, press **Ctrl+S** and assign it to a model. For example, changing the Codemode limit and disabling one rule leaves all other settings, including new rules, linked to Minimal.
- **Duplicate** makes an independent copy of the current settings. Existing local presets stay independent. Duplicating or exporting a linked preset uses its effective settings, not the link.

Each linked preset appears under its template with its override count. **Independent** presets do not follow a template, even if their names match. **✓ Active** marks the preset in use. Press **p** to see overrides or **a → Reset to inherited** to remove one, then **Ctrl+S**. Rules (including variant choices), tool descriptions, extension switches and exact startup exclusions are tracked individually. Choosing **Pi default** for Codemode overrides the bundle limit; resetting it follows the bundle again.

After a package update, new or changed automation rules and bundled global AGENTS.md replacements requiring confirmation stay off in linked presets. The Presets list shows the pending count beside each affected copy, e.g. **⚠ 2 updates** or **⚠ 2** when space is tight. Use **a → Review updates** to enable them or keep them off, then **Ctrl+S** to clear the badge. Cancelling leaves them pending. The settings file stores the bundle ID, overrides, consent fingerprints and local metadata, not a copy of the bundle.

Older direct assignments (`bundledModels`) appear as linked copies with zero overrides, named after the bundle ID (for example, `reviewer`, or `reviewer (2)` if that name is taken). Reading the catalog does not rewrite settings. The next preset or assignment save stores these copies with their existing assignments and current automation; subsequent changes follow the same review rules as other linked presets.

To share changes, save a local preset and choose **a → Export preset**. Enter a new `.json` path relative to the working directory or an absolute path. Existing files are never overwritten. **Review the JSON before committing:** exclusions and overrides include unredacted text. The export omits model assignments, rule history, personal instruction selections and unsupported local sources. It reports omitted settings before writing.

Built-in overrides keep their source IDs. User extensions under the agent directory’s `extensions/`, `npm/node_modules/` and `git/` use `agent:` paths. Pi documentation exclusions use `${PI_PACKAGE}` for the running installation. Exclusions are exported only for tool declarations, `tools`, `docs` and `rules` sections, and exact stock preamble, model and Pinote proposal text. To update Minimal, review the diff, replace `presets/minimal.json` and run `npm test`. To ship another preset, also register its filename stem in `bundleIds` in `src/instructions.ts`. Project JSON is never auto-loaded.
