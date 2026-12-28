# Privacy and limitations

What Pi Context stores and what it can’t guarantee.

- Files contain **unredacted** requests: prompts, tool output, secrets in context, and embedded images may be included. Files use mode `0600` and unique names. They are not automatically removed or size-limited; delete them when finished.
- The startup snapshot and exclusions contain **unredacted** instructions and tool declarations. The snapshot is stored in session entries; presets and legacy exclusions contain the excluded text. Treat both as sensitive. Full captured requests are not retained in memory after saving; while capture is on, a copy of the current call's transcript is held until its request or the turn's end.
- The context change log contains **unredacted** instruction and tool text. Files use mode `0600`. It keeps the latest 100 changes for each model, preset and mode combination; to reset it, delete `$XDG_STATE_HOME/pi-context/context-log/` (normally `~/.local/state/pi-context/context-log/`) and any [log from an earlier version](capture.md#context-change-log) left in the agent directory.
- Exclusions are not a security boundary or a tool-execution permission system. They cannot erase prior requests, assistant recollections, provider-owned prompts, or text repeated in conversation. Compaction and other auxiliary model calls are outside the normal request hook.
- The captured payload is the request body at this hook, not HTTP headers or proof of delivery. Later extensions can modify it; load this extension after request-transforming extensions for the closest view. SDK/provider transformations and remote prompt processing are outside its scope.
- Retries appear separately only when the provider invokes the hook again. Separate delegate processes need their own loaded extension; this package does not aggregate them.
- The settings menu requires interactive TUI mode. Context changes are allowed only while idle. Load after extensions that change prompts: later hooks can reintroduce text. Unsupported or malformed prompt markup remains literal; normalization never replaces the original request text.
