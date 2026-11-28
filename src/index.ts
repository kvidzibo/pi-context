import { mkdir, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DynamicBorder, getSettingsListTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, SettingsList, Text } from "@earendil-works/pi-tui";
import { saveRequest, terminalSafe, type SaveFormat } from "./capture.ts";
import { startupControls } from "./controls.ts";

export default function contextInspector(pi: ExtensionAPI) {
  const controls = startupControls(pi);
  let capturing = false;
  let directory = suggestedDirectory();
  let format: SaveFormat = "Normalized YAML";
  let savedPaths: string[] = [];
  // Transcript of the latest model call, kept until its provider request arrives.
  let pending: { payload: unknown; directory: string; format: SaveFormat } | undefined;

  function suggestedDirectory() { return join(tmpdir(), `pi-context-${randomUUID()}`); }
  function reset() {
    capturing = false;
    directory = suggestedDirectory();
    format = "Normalized YAML";
    savedPaths = [];
    pending = undefined;
  }
  async function prepareDirectory(path: string, cwd: string) {
    const input = path.trim();
    if (!input || /[\r\n\0]/.test(input)) throw new Error("Enter one folder path.");
    const expanded = input === "~" ? homedir() : input.startsWith("~/") ? join(homedir(), input.slice(2)) : input;
    const resolved = resolve(cwd, expanded);
    await mkdir(resolved, { recursive: true, mode: 0o700 });
    return realpath(resolved);
  }
  async function save(payload: unknown, target: string, output: SaveFormat, prefix: string | undefined, ctx: ExtensionContext) {
    const paths = savedPaths;
    try {
      paths.push(await saveRequest(payload, target, output, prefix));
    } catch (error) {
      ctx.ui.notify(terminalSafe(`Could not save ${output} context request: ${error instanceof Error ? error.message : error}`), "error");
    }
  }
  // Providers that expose no request payload never fire before_provider_request.
  async function saveTranscript(ctx: ExtensionContext) {
    const transcript = pending;
    pending = undefined;
    if (transcript) await save(transcript.payload, transcript.directory, transcript.format, "transcript", ctx);
  }
  async function reportSaved(_event: unknown, ctx: ExtensionContext) {
    await saveTranscript(ctx);
    if (savedPaths.length) pi.appendEntry("context-saved", { paths: savedPaths.splice(0) });
  }

  pi.registerEntryRenderer<{ paths: string[] }>("context-saved", (entry, _options, theme) =>
    new Text(theme.fg("dim", (entry.data?.paths ?? []).map((path) =>
      `Context ${/(^|-)transcript-/.test(basename(path)) ? "transcript" : "request"} saved: ${terminalSafe(path)}`).join("\n")), 1, 0));
  pi.on("session_start", reset);
  pi.on("session_shutdown", reset);
  pi.on("turn_end", reportSaved);
  pi.on("agent_end", reportSaved);
  // Registered after the startup controls, so the transcript reflects their exclusions.
  pi.on("context_with_system", async (event, ctx) => {
    await saveTranscript(ctx);
    if (!capturing) return;
    pending = {
      payload: structuredClone({
        source: "context_with_system",
        note: "Pi-side transcript, not the provider request: this provider exposed no request payload.",
        model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
        messages: event.messages,
      }),
      directory,
      format,
    };
  });
  pi.on("before_provider_request", async (event, ctx) => {
    pending = undefined;
    if (capturing) await save(event.payload, directory, format, undefined, ctx);
  });

  pi.registerCommand("pi-context", {
    description: "Preview and control startup context, trace sources, or capture requests",
    handler: async (args, ctx) => {
      if (args.trim()) {
        ctx.ui.notify("Usage: /pi-context", "warning");
        return;
      }
      if (ctx.mode !== "tui") {
        ctx.ui.notify("The context menu requires TUI mode.", "warning");
        return;
      }
      let selected = "capture";
      while (true) {
        const action = await ctx.ui.custom<string | undefined>((tui, theme, _keys, done) => {
          const settings = new SettingsList([
            { id: "capture", label: "Capture", currentValue: capturing ? "on" : "off", values: ["off", "on"],
              description: "Save future requests, unredacted. Off pauses saving." },
            { id: "output", label: "Output", currentValue: format, values: ["Normalized YAML", "YAML", "JSON"],
              description: "Normalized YAML is a transformed reading view, not the exact request." },
            { id: "directory", label: "Output directory", currentValue: terminalSafe(directory), values: [terminalSafe(directory)],
              description: terminalSafe(directory) },
            ...controls.items(),
          ], 7, getSettingsListTheme(), (id, value) => {
            if (id === "output") format = value as SaveFormat;
            else done(id);
          }, () => done(undefined));
          settings.selectItem(selected);
          const container = new Container();
          container.addChild(new DynamicBorder());
          container.addChild(settings);
          container.addChild(new DynamicBorder());
          return Object.assign(container, {
            capturesViewportInput: true,
            handleInput(data: string) { settings.handleInput(data); tui.requestRender(); },
          });
        });
        if (!action) return;
        selected = action;
        try {
          if (await controls.handle(action, ctx)) return;
          if (action === "capture") {
            if (!capturing) directory = await prepareDirectory(directory, ctx.cwd);
            capturing = !capturing;
            pending = undefined;
          } else if (action === "directory") {
            const folder = await ctx.ui.editor("Output directory (unredacted requests)", directory);
            if (folder !== undefined) directory = await prepareDirectory(folder, ctx.cwd);
          }
        } catch (error) {
          ctx.ui.notify(terminalSafe(error instanceof Error ? error.message : String(error)), "error");
        }
      }
    },
  });
}
