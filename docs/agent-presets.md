# Agent presets and launch CLI

Use a saved preset for child agents and reviewers.

## Choose a preset

Launchers select a saved local preset **by name**. With pi-context 0.36.0+ and a compatible launcher, choose a preset under **/pi-child → Pi Context** or **/pi-review → Pi Context**. The launcher saves `contextPreset` in its own settings. **Default** follows the exact model assignment, if any. Named selections override the model for that worker only. Customize or duplicate a bundled template before selecting it.

**Breaking change in 0.36.0:** Update Pi Context and your launchers together, then reload them before starting workers. Older launchers cannot request a plan and may run without filtering. Reselect each saved preset in its launcher. Old agent assignments no longer apply; without a selection, the launcher uses **Default**. The next explicit preset save drops obsolete `/agent/…` keys, keeping local copies and model assignments. Reading settings does not rewrite them.

Renaming or deleting a preset does not rewrite external settings: reselect it in the launcher before retrying. A missing name is an error, not permission to fall back.

Worker does not disable extensions by default: provider requirements and installation paths vary. For a leaner worker, highlight **Bundled · Worker**, press **a → Customize**, name the copy and open **Extensions**. Keep the child's provider (e.g. pi-claude-bridge) and branch guard. Disable parent-only tools such as review, task tracking, delegation and interactive browser or UI extensions. Press **Ctrl+S**, then select the copy in **/pi-child → Pi Context**. This leaves the parent's extensions unchanged.

Enable pi-context as a user extension in the child. With an allowlist or nonempty denylist, the launcher uses `--no-extensions` and explicit `-e` paths **before any worker extension runs**. The list includes pi-context and only enabled user extensions and built-ins permitted by the preset. If a launch is also provider-only, both restrictions apply. Project extensions and project extension overrides are not included, even in trusted folders: passing a project path as `-e` would bypass Pi's trust check. Keep any required provider enabled at user scope. If Pi needs to install a user package, resolve it with a normal Pi startup before retrying the filtered launch. Filtered launch plans and exports pass resolved entry paths, so repointing a discovery symlink after planning does not redirect the load. This does not freeze file contents. The launcher retains its own guard. Without a filter, normal Pi discovery applies unless the preset restricts launches to providers, as Reviewer does below. Neither path writes Pi settings.

## Dedicated pi-review preset

With pi-context enabled, open **/pi-context → Presets**, press **Enter** on **Bundled · Reviewer**, confirm and name the copy `reviewer`. Press **Ctrl+S**, then select `reviewer` in **/pi-review → Pi Context**. If you already have a Reviewer copy, select it directly.

Pi-review resolves a fresh launch plan for each attempt, including fallback models. It decides whether to replace its default checks based on the explicit selection, isolation, preset tags and enabled instructions. **Bundled · Reviewer** opts in via the `replace-review-methodology` tag. Use **Instructions** to customize the checks. Safety, tool use and reporting stay with pi-review. Older independent copies without the tag keep the default checks. To opt in, make a new copy of the template and select it.

**Bundled · Reviewer** is provider-only (`"launchExtensions": "providers"`). Alongside its review tools, the worker loads only pi-context and the extensions needed for that attempt’s provider. Built-in providers need no mapping. For extension-backed providers, open **/pi-review → Edit raw JSON** and add `providerExtensions` to the existing `review.json`:

```json
{
  "providerExtensions": ["claude-bridge=/absolute/path/to/pi-claude-bridge/index.ts"]
}
```

Use the provider ID before the first `/` in `provider/model` and the absolute path to a trusted extension enabled in Pi’s user settings. Add another entry for a fallback provider if needed. Pi-context selects only matching paths and rejects project-only extensions or paths excluded by the preset.

## Launch tools

In **Presets**, edit a saved copy and open **Startup → Launch tools**. Enter distinct core names separated by commas (e.g. `read,bash`), or clear the field to use Pi defaults. Save with **Ctrl+S**. The [launch CLI](#launch-cli) passes this selection as Pi’s `--tools` on the next launch. This replaces the normal tool selection and can also hide extension tools; it does not unload extensions, disable MCP or sandbox Bash. It doesn't change the current session or ordinary `pi` startup. Other launchers can keep their own tool policy.

**Presets** and the preset’s **Startup** tab estimate and list only the selected tools. The bottom bar, startup table and exports keep describing the current session.

## Launch CLI

Run `pi-context --help`, or add `--help` after `export`, `launch`, `package` or `status`, to list the options.

To inspect a launch without a running parent, run `pi-context launch --preset "My worker" --model provider/id` in the worker directory. If the executable isn’t on PATH, use `node /absolute/path/to/pi-context/bin/pi-context.js` instead of `pi-context`. The usual npm package directory is `~/.pi/agent/npm/node_modules/@kvidzibo/pi-context`.

Use the worker’s `PI_CODING_AGENT_DIR`. For both launch and export, an explicit `PI_PACKAGE_DIR` (Pi SDK package root) wins. Otherwise the CLI reads the current release from `PI_MANAGED_INSTALL_ROOT` or the managed `pi` on PATH, independently of the worker’s settings directory. With no managed install it uses pi-context’s installed peers. Pass `--model` explicitly for model matching and provider selection. The CLI no longer infers a model from the launching extension's environment.

For a provider-only preset with a known model, pass `--provider-extension PROVIDER=/absolute/path/to/entrypoint` once per required user extension.

Stdout is a single JSON object. Append its `args` array to Pi's command line and merge its `env` strings into the child environment. Never evaluate the output as shell code. Assigned presets include a verifier extension: it keeps the preset and fingerprint in the Pi process across reloads, removing both from the environment so ordinary workers don’t inherit them. If the preset changed or pi-context did not load, it stops input before model dispatch. Default uses normal discovery. On nonzero exit, report stderr and do not launch. The command reads saved settings, not an open editor draft.
