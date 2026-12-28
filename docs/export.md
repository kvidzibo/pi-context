# Export startup context as YAML

Write the projected startup context of a preset to a file, from a shell or in Pi.

**From a shell**, run `pi-context export` in the project directory. Enter the number beside a preset, or press Enter to cancel. For scripts, pass the full name with `--preset`, including the prefix for bundled presets:

```bash
pi-context export --output context.yml
pi-context export --preset "Bundled · Worker" --output worker.yml
pi-context export --preset "My local preset" --model provider/id
pi-context export --preset Default
```

The picker uses stderr. Without `--output`, stdout is [Normalized YAML](capture.md#output-formats). With `--output`, the CLI creates a new `.yml` or `.yaml` file (mode `0600`) and refuses to overwrite it. Use `--model` to select a specific model instead of Pi's default. See [Launch CLI](agent-presets.md#launch-cli) if the executable or Pi dependencies aren't on PATH.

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

The projection uses the session's known tools and startup messages, not conversation history or a simulated worker launch. For an actual provider request, use [Capture](capture.md#request-capture).
