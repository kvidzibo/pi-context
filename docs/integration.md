# Integrate an extension or launcher

Events for extension authors. To label contributions in Startup and Live, see [Extension attribution](live.md#extension-attribution).

## Extension prompt previews

Loaded extensions can preview rule bullets and custom system sections before the first request. For example, pi-child 0.42.0+ appears under **Prompt context** and as **pi-child · child_cli** in Startup. Previews count toward estimates and appear in YAML exports, never in requests or captured snapshots. Exclusions still require exact text: a placeholder won't match a real session path. To omit an extension, disable it under **Extensions**.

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

## Launch presets in-process

Enable pi-context in the parent. On `pi.events`, the listener calls `reply` synchronously with a promise. No reply means the API is unavailable. Propagate errors; never retry a failed named launch unfiltered.

- **List**: emit `pi-context:presets-v1` with `{ reply }`. The promise resolves to `["Default", ...savedLocalNames]`. Store the selected name in your extension, not in the shared catalog.
- **Plan**: emit `pi-context:launch-v2` with `{ preset, model, cwd, reply }` (exact name, `provider/id`, absolute worker directory). Optionally include `providerExtensions` as an array of the same `PROVIDER=PATH` strings as the CLI. The promise resolves to a plan or, only for **Default** without a matching model assignment, `undefined`.
- **Launch**: clear inherited `PI_CONTEXT_PRESET` and `PI_CONTEXT_FINGERPRINT`. For a plan, set these to the requested name and `plan.fingerprint` on the worker only. If `plan.extensions` is present, pass `--no-extensions` and one `-e` per listed path before startup. A name without a launch fingerprint is ignored. Pi-context remembers both across reloads and removes `PI_CONTEXT_PRESET` from the worker’s environment, so a Pi started from the worker’s shell uses its own model’s preset. `PI_CONTEXT_FINGERPRINT` stays for your verification. To honor optional `plan.launchTools`, pass `--tools` and `plan.launchTools.join(",")`. Never expand a launcher’s own tool restrictions.
- **Verify**: before accepting input, emit `pi-context:active-v1` with `{ reply }` in the worker and require a synchronous string matching the fingerprint. Stop on missing or changed presets.

Plans also expose optional `launchExtensions: "providers"`, opaque `tags` and `ruleIds` (bundled choices excluding potentially hidden rules). These describe the preset, not proof of final prompt delivery.
