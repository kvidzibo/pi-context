import { mkdir, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getAgentDir, SettingsManager, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { extensionsPanel } from "./extensions.ts";
import { checkPinnedPi, requirePackaged } from "./pinned.ts";
import { namedPreset, presetNames, readCatalog, unlessUnused } from "./catalog.ts";
import { contextSources } from "./sources.ts";
import { hiddenTools } from "./codemode-only.ts";
import { sentMessages } from "./history.ts";
import { livePanel } from "./live.ts";
import { presetEditor } from "./presets.ts";
import { modelPanel } from "./models.ts";
import { reason } from "./profile.ts";
import { preview, type Navigation, type Panel } from "./preview.ts";
import { captureBar } from "./bar.ts";
import { openDirectory } from "./open-directory.ts";
import { saveRequest, terminalSafe, type SaveFormat } from "./capture.ts";
import { startupControls } from "./controls.ts";
import { DEFAULT_EDITOR, isEditor, loadPreferences, savePreferences } from "./preferences.ts";

const BAR = "pi-context-capture";

export default function contextInspector(pi: ExtensionAPI) {
  const agentDir = resolve(getAgentDir());
  try { checkPinnedPi(agentDir); } catch (error) {
    // Pi only reports a failed extension and continues, which would run the wrong setup.
    console.error("pi-context:", (error as Error).message);
    process.exit(1);
  }
  const settingsPath = join(agentDir, "context-settings.json");
  const controls = startupControls(pi, settingsPath, agentDir);
  let menuOpen = false;
  let capturing = false;
  let editor = DEFAULT_EDITOR;
  // Files saved since capture was last turned on, shown in the bar. Replaced per recording,
  // so a write still in flight cannot count towards the next one.
  let recording = { saved: 0 };
  let refreshCapture: (() => void) | undefined;
  let refreshLive: (() => Promise<void>) | undefined;
  let redrawBar: (() => void) | undefined;
  // Incremented per session, so a late editor failure is not reported to a replaced session.
  let session = 0;
  let directory = suggestedDirectory();
  let format: SaveFormat = "Normalized YAML";
  // Transcript of the latest model call, kept until its provider request arrives.
  let pending: { payload: unknown; directory: string; format: SaveFormat } | undefined;
  let promptOptions: { forceSystemPrompt?: string } | undefined;

  function suggestedDirectory() { return join(tmpdir(), `pi-context-${randomUUID()}`); }
  function reset(_event: unknown, ctx: ExtensionContext) {
    session++;
    menuOpen = false;
    directory = suggestedDirectory();
    format = "Normalized YAML";
    setCapturing(false, ctx);
  }
  function setCapturing(on: boolean, ctx: ExtensionContext) {
    capturing = on;
    pending = undefined;
    recording = { saved: 0 };
    redrawBar = undefined;
    refreshCapture?.();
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
      if (current === session) ctx.ui.notify(terminalSafe(`Could not open the output directory: ${reason(error)}`), "error");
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
    const counter = recording;
    try {
      await saveRequest(payload, target, output, prefix);
      counter.saved++;
      redrawBar?.();
    } catch (error) {
      ctx.ui.notify(terminalSafe(`Could not save ${output} context request: ${reason(error)}`), "error");
    }
  }
  // Providers that expose no request payload never fire before_provider_request.
  async function saveTranscript(ctx: ExtensionContext) {
    const transcript = pending;
    pending = undefined;
    if (transcript) await save(transcript.payload, transcript.directory, transcript.format, "transcript", ctx);
  }
  pi.on("session_start", async (event, ctx) => {
    reset(event, ctx);
    // The startup controls already report an unreadable settings file.
    editor = (await loadPreferences(settingsPath).catch(() => undefined))?.editor ?? DEFAULT_EDITOR;
  });
  pi.on("session_shutdown", reset);
  pi.on("turn_end", async (_event, ctx) => {
    await saveTranscript(ctx);
    await refreshLive?.();
  });
  pi.on("agent_end", (_event, ctx) => saveTranscript(ctx));
  // Keep Pi's own object: extensions loaded later can still force a prompt for this run.
  pi.on("before_agent_start", event => { promptOptions = event.systemPromptOptions; });
  pi.on("agent_settled", () => {
    promptOptions = undefined;
    return refreshLive?.();
  });
  pi.on("session_compact", () => refreshLive?.());
  // Registered after the startup controls, so the transcript reflects their exclusions.
  pi.on("context_with_system", async (event, ctx) => {
    await saveTranscript(ctx);
    if (!capturing) return;
    pending = {
      payload: structuredClone({
        source: "context_with_system",
        note: "Pi-side transcript, not the provider request: this provider exposed no request payload.",
        model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
        messages: sentMessages(event.messages, promptOptions?.forceSystemPrompt, hiddenTools(pi, ctx.model, controls.codemodeOnly)),
      }),
      directory,
      format,
    };
  });
  pi.on("before_provider_request", async (event, ctx) => {
    pending = undefined;
    if (capturing) await save(event.payload, directory, format, undefined, ctx);
  });

  function capturePanel(ctx: ExtensionContext): Panel {
    const output: SaveFormat[] = ["Normalized YAML", "YAML", "JSON"];
    const record = async () => {
      if (!capturing) directory = await prepareDirectory(directory, ctx.cwd);
      setCapturing(!capturing, ctx);
    };
    const cycle = () => { format = output[(output.indexOf(format) + 1) % output.length]; };
    const panel: Panel = {
      title: "Request capture", summary: "",
      banner: "Unredacted files may contain secrets. Only future requests are saved.",
      items: [
        { section: ["This session"], id: "capture", label: "Recording", enter: record, space: record,
          hint: "If no provider request is available, Pi saves its transcript instead.",
          source: "Session only", raw: "Save each provider request. When no payload is exposed, save the Pi transcript instead." },
        { id: "output", label: "File format", value: format, enter: cycle, space: cycle, enterLabel: "next format",
          hint: "Normalized YAML is a reading view. YAML and JSON keep original values.",
          source: "Output format", raw: "Normalized YAML is a transformed reading view. Choose JSON or YAML for original values." },
        { id: "directory", label: "Save to", value: directory, enterLabel: "edit path", source: "Destination", raw: directory,
          enter: async () => {
            const folder = await ctx.ui.editor("Session output folder · Created if missing. Files may contain secrets.", directory);
            if (folder !== undefined) directory = await prepareDirectory(folder, ctx.cwd);
            redrawBar?.();
          } },
        { id: "open", label: "Open folder", value: "Open in " + editor + "  ↗", enterLabel: "open folder", source: "Open in editor", raw: editor + " " + directory,
          enter: async () => {
            directory = await prepareDirectory(directory, ctx.cwd);
            open(ctx);
          } },
        { section: ["All sessions"], id: "editor", label: "Editor command", enterLabel: "edit command", value: editor, source: "Saved for all sessions",
          raw: "Shell command used to open the output directory. The path is passed as its last argument.",
          enter: async () => {
            const command = (await ctx.ui.editor("Editor command · Saved for all sessions. Pi appends the folder path.", editor))?.trim();
            if (command === undefined) return;
            if (!isEditor(command)) throw new Error("Enter one command line.");
            await savePreferences(settingsPath, [], command);
            editor = command;
            redrawBar?.();
          } },
      ],
    };
    // A click on the capture bar can stop recording while the tab is open.
    refreshCapture = () => {
      panel.items[0].value = capturing ? "Stop recording" : "Start recording";
      panel.items[0].enterLabel = capturing ? "stop" : "start";
      panel.summary = capturing ? "● Recording" : "○ Off";
    };
    refreshCapture();
    return panel;
  }

  async function exportStartup(ctx: ExtensionCommandContext, requested?: string) {
    // Read saved presets without reselecting the session's active preset.
    const { presets } = await readCatalog(settingsPath, agentDir, unlessUnused(requested));
    const name = requested ?? await ctx.ui.select("Export unredacted startup context as Normalized YAML", presetNames(presets));
    if (!name) return;
    requirePackaged(agentDir, name);
    const data = await controls.startupContext(ctx, namedPreset(presets, name));
    const path = await saveRequest(data, await prepareDirectory(directory, ctx.cwd), "Normalized YAML", "startup");
    const warning = data.warnings.length ? " · Check instruction warnings in the file" : "";
    ctx.ui.notify(terminalSafe(`Exported ${name} (unredacted)${warning}: ${path}`), warning ? "warning" : "info");
  }

  pi.registerCommand("pi-context", {
    description: "Inspect live context, manage presets and capture requests, or export a preset's startup context as YAML",
    handler: async (args, ctx) => {
      const target = args.trim();
      const exporting = /^export(?:\s+(.+))?$/.exec(target);
      if (target && target !== "live" && !exporting) return ctx.ui.notify("Usage: /pi-context [live | export [preset name]]", "warning");
      if (ctx.mode !== "tui") return ctx.ui.notify("The context menu requires TUI mode.", "warning");
      if (menuOpen) return;
      menuOpen = true;
      const current = session;
      try {
        if (exporting) {
          try { await exportStartup(ctx, exporting[1]); }
          catch (error) { ctx.ui.notify(terminalSafe("Could not export context: " + reason(error)), "error"); }
          return;
        }
        try { await controls.refresh(ctx); } catch (error) { ctx.ui.notify(terminalSafe(reason(error)), "error"); }
        const nav: Navigation = { tab: target ? "Live" : "Presets", selected: {} };
        // Esc closes the menu if it opened on Live, until another tab is visited.
        let direct = nav.tab === "Live";
        const expanded = new Set<string>();
        const instructionFolds = new Set<string>();
        let finished = false;
        const finish = () => { finished = true; };
        const editor = presetEditor(pi, ctx, controls, nav, finish);
        const build = async () => {
          const panel = nav.tab === "Presets" ? await editor.overview()
            : nav.tab === "Startup" ? await controls.panel(ctx, finish, editor.draft, editor.draft ? editor.folds : undefined)
            : nav.tab === "Live" ? livePanel(controls.applyPreset(ctx.sessionManager.buildSessionProjection().messages), ctx.getContextUsage(), nav, contextSources(pi.events), pi.getAllTools(),
              hiddenTools(pi, ctx.model, controls.codemodeOnly), window => controls.contextLimit(ctx, window))
            : nav.tab === "Instructions" ? await modelPanel(ctx, agentDir, editor.draft, instructionFolds)
            : nav.tab === "Extensions" ? await extensionsPanel(pi, ctx, agentDir, expanded, editor.draft, controls.codemodeOnly)
            : nav.tab === "Settings" ? controls.settings(ctx)
            : capturePanel(ctx);
          await editor.decorate(panel);
          if (direct) panel.back = undefined;
          return panel;
        };
        while (!finished) {
          direct &&= nav.tab === "Live";
          try {
            const panel = await build();
            if (nav.tab === "Live") panel.watch = show => {
              const refresh = async () => {
                const next = await build();
                // The tab can close while the new panel is built.
                if (refreshLive === refresh) show(next);
              };
              refreshLive = refresh;
            };
            const action = await preview(ctx, nav, panel);
            if (!action) { if (await editor.discard()) return; continue; }
            try { await action(); }
            catch (error) { ctx.ui.notify(terminalSafe(reason(error)), "error"); }
          } finally {
            refreshCapture = refreshLive = undefined;
          }
        }
      } finally {
        if (current === session) menuOpen = false;
      }
    },
  });
}
