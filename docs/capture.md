# Request capture and context log

Save provider requests, and see when a model’s instructions or tools changed.

## Request capture

**File format** defaults to **Normalized YAML** and cycles through YAML and JSON. The output directory defaults to a unique temporary path. Relative paths resolve from the working directory; `~` is supported. Missing directories are created with mode `0700`. Existing directory permissions are unchanged. Esc cancels directory editing.

Choosing a format or directory does not enable capture. Choose **Start recording** to save each future provider request, including tool follow-ups. **Stop recording** pauses saving. Capture settings are session-local and reset on session switch or `/reload`: capture off, Normalized YAML output, and a new temporary path. Named presets and Default’s expansion state are retained. Nothing is saved retroactively.

While capture is on, a bar below the editor shows `● capture`, the number of files saved since it was turned on, the output directory, and `open in <editor command>`. Narrow terminals drop the path, then the count. In fullscreen mode, click the capture text to stop capture and remove the bar, or click the open label to open the directory. Regular mode leaves the mouse to the terminal: use **Recording** and **Open folder** on the Capture tab instead.

**Editor command** is a shell command run in Pi's shell (bash where available; the `shellPath` setting applies), from the session's working directory, with the output directory as its last argument, for example `code` or `code -n`. It runs detached without a terminal, so use a graphical editor or a command that opens its own window. It is saved in `context-settings.json` alongside named presets and applies to all sessions; a failure to start or a non-zero exit is reported.

Some providers, such as SDK bridges, expose no request payload. For those, capture saves a `transcript` file instead of a `request` file: Pi's own transcript (system prompt, tool declarations and messages) before provider conversion, with `source: context_with_system`. Tools that codemode only hides are left out, and a prompt forced by another extension replaces Pi’s, as in the request. Message changes made by extensions loaded after pi-context are not included. It is not the provider's request body, and can include entries Pi never sends to the model, such as `!!` shell output.

At each turn's end, a display-only transcript entry lists saved paths. These entries never enter model context. Write errors are reported without blocking requests or claiming success.

## Context change log

To see when a model’s instructions or tools changed, read the numbered JSON files in `$XDG_STATE_HOME/pi-context/context-log/` (normally `~/.local/state/pi-context/context-log/`). Logging is automatic in every mode. Each agent directory has its own folder, such as `agent-1a2b3c4d`, so pinned setups stay separate. Inside it, each model, preset and mode combination has its own folder, which keeps the latest 100 changes. Pi-review workers also split history by the review type supplied at launch (`variant`: `review:code` or `review:files`). Each type starts with its own baseline, so switching between them is not a change.

A file is added when a session’s first request differs from the latest file, or when its context changes later, whatever the cause: preset edits, rule files, the global AGENTS.md, extensions or Pi updates. A session already running with older context adds nothing until its own context changes.

Each file has the time, model, preset, mode, session ID, working directory, the full `context`, and `changes`: the added and removed lines per prompt section or tool. Tools that codemode only hides from the model are left out. Up to version 0.68.0 they were logged, so the first file after updating can list them as removed. `event` is `first` for a new combination, then `changed`. A changed part with no added or removed lines was reordered or differs only in blank lines. `part order` lists sections or tools that moved relative to each other. To list changes for one model:

```bash
jq -r 'select(.model == "provider/id" and .event == "changed") | [.time, .preset, .variant, .session, ([.changes[].part] | join(", "))] | @tsv' ~/.local/state/pi-context/context-log/*/*/*.json | sort
```

Earlier versions kept the log in `$PI_CODING_AGENT_DIR/context-log/`. It is moved the next time a session checks its context. A link stays there so that sessions still running an earlier version write to the new location. Remove the link once none are left. If a new log already exists, the old one goes beside it in a folder with an extra suffix, such as `agent-1a2b3c4d-5e6f7a8b`, which the command above also reads. If the state directory is on another file system, the old log stays where it is, and sessions running an earlier version keep using it. Move or delete it yourself.

The log reflects context after preset exclusions and description overrides. It leaves out conversation and extension messages, project instruction files outside the agent directory, working directories, names directly inside the temporary directory (shown as `/tmp/*`) and launch time budgets, since these vary without the setup changing. A prompt forced by another extension is logged as is, including any project text it contains. If another extension rewrites the project instructions section, or a prompt containing them arrives as plain text, that part is omitted. Changes made by extensions loaded after pi-context are not visible.

## Output formats

File names start with the local date and time, such as `20261128-184558-123-request-1a2b3c4d.normalized.yml`, so sorting by name follows local time.

- **JSON** (`.json`): pretty-printed provider request data.
- **YAML** (`.yml`): the same data, with literal blocks for multiline strings where possible. This is a readable serialization, not the original JSON wire format.
- **Normalized YAML** (`.normalized.yml`): a labeled, transformed reading view. Paired standalone tags become ordered sections with attributes and content. Embedded JSON objects/arrays become structures, including nested encoded JSON. Markdown headings, paragraphs, lists, and separators become ordered blocks; list nesting and numbering are retained.

Normalization is conservative, not a general document converter. Inline syntax, code, blockquotes, HTML comments, malformed tags, and invalid/duplicate-key JSON remain literal. Tags and JSON inside lists stay within their items. Blank prose lines are omitted; code whitespace and original empty JSON fields are preserved. Quoted attributes are not entity-decoded. Parsing stops at 64 nested levels. Use JSON or YAML when original values matter.
