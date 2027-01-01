# Live context and extension attribution

Inspect the current session, and label what each extension contributes.

## Live context

After the first assistant response, **Presets** and **Live** show **First request** for the current session branch. This is Pi’s recorded input for that response, including cache reads and writes (shown separately), not a startup estimate or a bill. It includes the first user message and can reflect provider formatting and other extensions. It excludes output and later requests. Switching presets does not change this historical figure. If the first response has no usable input counts, even after an error or cancellation, the display says unavailable rather than substituting a later request.

In fullscreen mode, click Pi’s context percentage or the live usage in the pi-context bottom bar to open **Live**. In either terminal mode, run **`/pi-context live`** or press **Shift+Tab** twice from Presets. Live reads the current branch, accounting for compaction and context edits. While open, it updates after each turn, when the agent finishes and after compaction, keeping the selected row. If you are reading an entry, it updates when you close it. It applies the active preset’s startup exclusions and description overrides, not unsaved edits. Expand a source to inspect individual messages or tool results. **s** ranks entries across sources. **p** toggles the side preview and **v** opens the reader. This tab is read-only and does not require recording.

The window meter uses Pi’s context usage, which can be unknown after compaction. It measures against the same [context limit](menu.md#bottom-bar) as the bottom bar. If Pi compacts before the model window is full, a line below shows how much it keeps free. The table independently estimates the projected messages, including the current system prompt and tool declarations. It [scales text](startup.md#how-tokens-are-estimated) to the current model. Tools that [codemode only](menu.md) hides from the model are left out; the `codemode` prompt section lists them instead. Shares use the sum of those estimates; bars scale to the largest row. Images count toward their message and appear as placeholders, as do thinking blocks. Turn numbers count assistant messages in the retained context. Text and tool arguments may contain secrets. Live does not save them or run other extensions’ request hooks. Use Capture to inspect a future provider request.

## Extension attribution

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
