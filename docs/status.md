# Show saved setup

`pi-context status` prints the saved setup without a running Pi. It needs Pi installed, changes no files and makes no model requests.

```bash
pi-context status
pi-context status --json
```

It reads `context-settings.json` in `PI_CODING_AGENT_DIR` (normally `~/.pi/agent`) and shows:

- **Presets:** each saved preset, the bundle it is linked to, its assigned models and its overrides. For a linked copy, overrides are the settings changed in the copy, even if its bundle has since adopted the same value. Extension overrides are left out while an allowlist replaces them. For other presets, they are the settings that differ from Default.
- **Bundles:** the bundled presets in this version.
- **Last logged context:** the size, time, model, preset and mode of the newest entry in the [context change log](capture.md#context-change-log), across all models and presets. Tokens are [estimated](startup.md#how-tokens-are-estimated) for the logged model.
- **Warnings:** settings or log files that could not be read.

The log only gains an entry when context changes, so the newest entry can be older than your last session, and it can come from a change during a session. Its size leaves out what the log leaves out, such as project instruction files and extension messages.

Excluded text, rewritten descriptions and other instruction text are never printed, only which section or tool they belong to. Preset names, model IDs and local paths are printed, so review the output before sharing it.

In JSON, `overrides` entries have a `kind` and a `value`. For `exclusion`, `true` means excluded and `false` means included again. For `description`, `true` means rewritten and `false` means the original. For `extension`, `true` means off. `lastLogged` is `null` when nothing is logged. Exit status is 1 when the settings file, or presets or assignments in it, cannot be used. Where possible, the rest is still printed with a warning. Log problems only add a warning.
