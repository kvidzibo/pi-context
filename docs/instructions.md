# Instructions

Use the **Instructions** tab of `/pi-context` to choose bundled rules, rule files and the global AGENTS.md per preset.

**Bundled rules** are off by default. Edit a named preset, open **Instructions** and press **Enter** to expand a [group](../instructions/): Development, Reasoning, Communication, Verification, Git, Environment, [Security](../instructions/security.md), Delegation, [Worker](../instructions/worker.md), [Reviewer](../instructions/reviewer.md) or [Manager](../instructions/manager.md). Highlight a rule to preview it beside or below the list, or press **v** for the full text. **≈ Selected** estimates the rules that are on, or shows **—** when none are. **All** estimates the entire row, even when off, and is hidden on narrow screens. The preset total reflects your selections.

**⚠ Not sent** marks rules that are on but excluded in Startup, for example with the whole **Rules** section, and rule files that can't be applied. Their group shows **⚠**, and a warning above the list explains why. To send the rules, restore **Rules** in Startup and exclude single lines instead.

Enabling automatic merges, pushes, or version bumps asks for confirmation.

**New** rules were added by an update after you created the preset. They are disabled. New presets and copies start with no **New** rules. Press **Enter** or **Space** on a **New** rule to mark it **Off** without enabling it. Press again to enable it. Reading or previewing a rule leaves it **New**. **Ctrl+S** saves your choices per preset.

Groups show how many rules are **New**. **Space** on a group skips those rules and enables the rest, or disables the rest if they are all on. When every rule is **New**, the group has no toggle.

For rules with variants, press a choice's number to select it, or **0** to turn the rule off. **Enter** or **Space** cycles through the choices and back to **Off**. For example, [Git → Merge PRs](../instructions/git.md) cycles **Never → Explicit approval → Automatic after review and CI → Off**. The preview shows all numbered choices with the selected one in bold. If the instructions don't fit, it shows the choice names instead. Press **v** for the full text. Only the selected text is added to the prompt. Enabling a group keeps existing selections and uses the first variant for **Off** rules. **All** uses that first variant when the rule is off.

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

On a named preset, **Additional rule files** can match the model automatically, use selected files, or use none. Space on a rule file selects or excludes it, switching to an explicit list. **Global AGENTS.md** can match automatically, keep the original, be turned off, or use a specific file. Only a global file that Pi loaded can be replaced or removed. This can also be `AGENTS.override.md` or `CLAUDE.md`; the row names the loaded file. User filenames refer to the shared trusted folders; [edits to their contents](#rule-file-updates) don’t change open sessions right away. Disable the standalone pi-model-rules extension before using these overrides.

**Global AGENTS.md** also offers two profiles based on [pi-model-rules](https://github.com/kvidzibo/pi-model-rules/tree/ce76b8a2e8824e372600171949dcc18d44762a14/examples). They never participate in **Match model** and require no files in your replacements folder. Both replace the entire global file in memory. Press **v** on the selected row to review the instructions before saving.

- [Bundled · GPT-6.3 Astra](../instructions/global/gpt-6.3-astra.md) includes automatic push and PR creation after review. It differs from the linked upstream profile in two ways: it requires a `Suggested: <answer>` recommendation for every choice, just like [Communication → Number questions and recommend options](../instructions/communication.md), and allows PR merges only with explicit user approval. Direct pushes to the default branch remain prohibited.
- [Bundled · Delegation only](../instructions/global/delegation.md) contains rules for the `delegate` tool with `recon` and `implement` roles. To keep your global instructions, use the **Delegation** group instead.

Named presets read their selected Markdown profiles from the agent directory, including in non-interactive runs. Put one `- ` or `* ` bullet per rule in `model-rules/`. Indented continuations join the preceding rule. With **Match model**, filenames match the model ID, with `*` as a wildcard; use `__` for a slash to match provider/ID. For example, `gpt-*.md` applies across providers and `openai__gpt-*.md` is provider-specific. All matching rules are combined least specific first. Invalid matching rules are reported, not partially applied. Custom prompts get a separate `model_rules` section. A forced prompt takes precedence.

With **Match model** for global instructions, the most specific matching Markdown file in `model-agents/` replaces **only the loaded global AGENTS.md** in memory. A missing global file is not added, and project instructions remain unchanged. On Default, **Enter** on either folder edits its path. Use an absolute or `~/` path, or clear the field to reset that folder. Changes to the other folder from another session are kept; if the same folder changed, saving fails so you can check the new path. Only point these at trusted directories: their contents become instructions.

## Rule-file updates

Changing the system prompt makes the provider rewrite its cached conversation. An open session therefore keeps its current rule files and AGENTS.md replacement when you edit, add or remove them, or change their folders. From the next prompt, the footer shows **⚠ /reload · rule update pending**.

The update applies on the first prompt after:

- `/reload`, or reopening the session
- compaction, unless the model has already replied since. If compaction happens in the middle of a run, the update stays pending
- switching to another model
- changing the active preset’s rule or global instruction choices

New sessions and child launches always use the files on disk. Previews and token estimates also show those, not the rules an open session is keeping. Pi itself reads the original AGENTS.md files only at startup and on `/reload`.
