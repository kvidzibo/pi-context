import { mkdir, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DynamicBorder, getAgentDir, getSettingsListTheme, SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, SettingsList, Text } from "@earendil-works/pi-tui";
import { captureBar } from "./bar.ts";
import { openDirectory, saveRequest, terminalSafe, type SaveFormat } from "./capture.ts";
import { startupControls } from "./controls.ts";
import { DEFAULT_EDITOR, isEditor, loadPreferences, savePreferences } from "./preferences.ts";

const BAR = "pi-context-capture";

export default function contextInspector(pi: ExtensionAPI) {
  const settingsPath = join(getAgentDir(), "context-settings.json");
  const controls = startupControls(pi, settingsPath);
  let capturing = false;
  let editor = DEFAULT_EDITOR;
  // Files saved since capture was last turned on, shown in the bar. Replaced per recording,
  // so a write still in flight cannot count towards the next one.
  let recording = { saved: 0 };
  // The open settings list, kept in step when the bar stops capture.
  let menu: SettingsList | undefined;
  let redrawBar: (() => void) | undefined;
  // Incremented per session, so a late editor failure is not reported to a replaced session.
  let session = 0;
  let directory = suggestedDirectory();
  let format: SaveFormat = "Normalized YAML";
  let savedPaths: string[] = [];
  // Transcript of the latest model call, kept until its provider request arrives.
  let pending: { payload: unknown; directory: string; format: SaveFormat } | undefined;

  function suggestedDirectory() { return join(tmpdir(), `pi-context-${randomUUID()}`); }
  function reset(_event: unknown, ctx: ExtensionContext) {
    session++;
    directory = suggestedDirectory();
    format = "Normalized YAML";
    savedPaths = [];
    setCapturing(false, ctx);
  }
  function setCapturing(on: boolean, ctx: ExtensionContext) {
    capturing = on;
    pending = undefined;
    recording = { saved: 0 };
    redrawBar = undefined;
    menu?.updateValue("capture", on ? "on" : "off");
    if (ctx.mode !== "tui") return;
    ctx.ui.setWidget(BAR, on ? (tui, theme) => {
      redrawBar = () => tui.requestRender();
      return captureBar(theme, () => ({ saved: recording.saved, directory, editor }), () => setCapturing(false, ctx), () => open(ctx));
    } : undefined, { placement: "belowEditor" });
  }
  function open(ctx: ExtensionContext) {
    const current = session;
    Promise.resolve().then(() => {
      // An untrusted project's settings must not choose the shell.
      const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
      return openDirectory(editor, directory, ctx.cwd, settings.getShellPath());
    }).catch((error: unknown) => {
      if (current === session) ctx.ui.notify(terminalSafe(`Could not open the output directory: ${error instanceof Error ? error.message : error}`), "error");
    });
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
    const counter = recording;
    try {
      paths.push(await saveRequest(payload, target, output, prefix));
      counter.saved++;
      redrawBar?.();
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
  pi.on("session_start", async (event, ctx) => {
    reset(event, ctx);
    // The startup controls already report an unreadable settings file.
    editor = (await loadPreferences(settingsPath).catch(() => undefined))?.editor ?? DEFAULT_EDITOR;
  });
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
            { id: "open", label: "Open output directory", currentValue: terminalSafe(editor), values: [terminalSafe(editor)],
              description: terminalSafe(`Runs: ${editor} ${directory}`) },
            { id: "editor", label: "Editor command", currentValue: terminalSafe(editor), values: [terminalSafe(editor)],
              description: "Shell command that opens the output directory. Saved for all sessions." },
            ...controls.items(),
          ], 9, getSettingsListTheme(), (id, value) => {
            if (id === "output") format = value as SaveFormat;
            else done(id);
          }, () => done(undefined));
          settings.selectItem(selected);
          menu = settings;
          const container = new Container();
          container.addChild(new DynamicBorder());
          container.addChild(settings);
          container.addChild(new DynamicBorder());
          return Object.assign(container, {
            capturesViewportInput: true,
            handleInput(data: string) { settings.handleInput(data); tui.requestRender(); },
          });
        });
        menu = undefined;
        if (!action) return;
        selected = action;
        try {
          if (await controls.handle(action, ctx)) return;
          if (action === "capture") {
            if (!capturing) directory = await prepareDirectory(directory, ctx.cwd);
            setCapturing(!capturing, ctx);
          } else if (action === "open") {
            directory = await prepareDirectory(directory, ctx.cwd);
            open(ctx);
          } else if (action === "editor") {
            const command = (await ctx.ui.editor("Editor command (the output directory is added as its last argument)", editor))?.trim();
            if (command !== undefined) {
              if (!isEditor(command)) throw new Error("Enter one command line.");
              editor = command;
              redrawBar?.();
              await savePreferences(settingsPath, [], editor);
            }
          } else if (action === "directory") {
            const folder = await ctx.ui.editor("Output directory (unredacted requests)", directory);
            if (folder !== undefined) directory = await prepareDirectory(folder, ctx.cwd);
            redrawBar?.();
          }
        } catch (error) {
          ctx.ui.notify(terminalSafe(error instanceof Error ? error.message : String(error)), "error");
        }
      }
    },
  });
}
