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

Run **`/pi-context`** to open Presets. **Enter** opens a preset, with its own Startup, Instructions and Extensions tabs. **Tab** and **Shift+Tab** switch tabs, **↑/↓** move, **v** reads the full selection and **Esc** goes back to Presets, then closes. **p** toggles the side preview; see [Menu, startup table and bottom bar](docs/menu.md#preview-pane).

- **Trim startup context:** press **u** on **Bundled · Minimal** to use it for the current model. To change it first, press **Enter**, or choose **+ New preset**, then save with **Ctrl+S** and assign it. The footer shows the estimated change from Default.
- **See what fills the context:** run `/pi-context live` to rank the current session’s messages and tool results.
- **Export a preset’s startup context:** run `pi-context export --preset Default --output context.yml` in the project directory, or `/pi-context export` in Pi.
- **Record provider requests:** open **Capture** and choose **Start recording**. Providers that expose no request, such as SDK bridges, get [Pi’s transcript](docs/capture.md#request-capture) instead.
- **Pin a setup for evals:** run `pi-context package --preset NAME --output DIR` (Linux and macOS).

Startup token counts are [estimates](docs/startup.md#how-tokens-are-estimated), not billed usage. **First request** shows the input Pi recorded. Exports, captures and logs are **unredacted** and may contain secrets. Exclusions are not a security boundary. See [Privacy and limitations](docs/privacy.md).

## Topics

| Topic | Covers |
| --- | --- |
| [Menu, startup table and bottom bar](docs/menu.md) | Tabs, side preview, footer fields, Codemode output limit and codemode only per model, moving from pi-model-rules and pi-extension-manager |
| [Presets and model assignments](docs/presets.md) | Create, save, assign and compare presets |
| [Bundled presets and export](docs/bundled-presets.md) | Minimal, Worker, Light Worker, Manager and Reviewer, linked copies, updates, sharing a preset |
| [Startup preview, exclusions and tool descriptions](docs/startup.md) | Leave out sections or tools, rewrite descriptions |
| [Instructions](docs/instructions.md) | Bundled rules, `model-rules/`, `model-agents/`, global AGENTS.md, rule-file updates |
| [Extensions](docs/extensions.md) | Denylists (per preset or global) and per-preset allowlists |
| [Agent presets and launch CLI](docs/agent-presets.md) | Presets for pi-child and pi-review, launch tools, `pi-context launch` |
| [Live context and extension attribution](docs/live.md) | First request, largest entries, the `context:sources-v1` event |
| [Export startup context as YAML](docs/export.md) | `pi-context export` and `/pi-context export` |
| [Show saved setup](docs/status.md) | `pi-context status`: presets, assignments, overrides and last logged size |
| [Freeze a setup](docs/freeze.md) | `pi-context package` for evals and long runs |
| [Request capture and context log](docs/capture.md) | Recording, output formats, history of context changes |
| [Integrate an extension or launcher](docs/integration.md) | Prompt preview and launch events |
| [Privacy and limitations](docs/privacy.md) | What is stored, what exclusions can’t do |
| [Development and publishing](docs/development.md) | Checks and releases |

## License

[MIT](LICENSE).
