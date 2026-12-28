// Loaded before Pi's SDK, so help works without a Pi install.
export const usage = {
  export: "Usage: pi-context export [--preset NAME] [--model PROVIDER/ID] [--output FILE]",
  launch: "Usage: pi-context launch --preset NAME [--model PROVIDER/ID] [--provider-extension PROVIDER=PATH]",
  package: "Usage: pi-context package --preset NAME [--preset NAME] --output NEW_DIRECTORY [--include FILE]",
  status: "Usage: pi-context status [--json]",
};

const commands = {
  export: `${usage.export}

Print the startup context for the current directory as Normalized YAML. Unredacted.

  --preset NAME         Saved or bundled preset, or Default. Asks if omitted.
  --model PROVIDER/ID   Use this model instead of Pi's default.
  --output FILE         Write a new .yml or .yaml file instead of stdout.`,
  launch: `${usage.launch}

Print the Pi arguments and environment for launching a preset, as JSON.

  --preset NAME         Saved preset, or Default for the model's assigned one.
                        Copy a bundled preset in /pi-context before launching it.
  --model PROVIDER/ID   Model used for assignments and provider extensions.
  --provider-extension PROVIDER=PATH
                        Absolute path to a provider's extension. Repeatable.`,
  package: `${usage.package}

Copy the Pi setup your presets use into a new folder.

  --preset NAME           Saved preset, or Default for the full setup. Repeatable.
  --output NEW_DIRECTORY  Folder to create.
  --include FILE          Another file to copy. Repeatable.`,
  status: `${usage.status}

Print saved presets, model assignments, overrides, bundles and the last logged
context size. Changes no files and leaves out instruction text.

  --json   Print JSON instead of text.`,
};

export const help = `Usage: pi-context COMMAND [OPTIONS]

  export    Print a preset's startup context as YAML
  launch    Print the Pi arguments and environment for a preset
  package   Copy a Pi setup for evals and long runs
  status    Print presets, assignments, overrides and the last logged size

Run pi-context COMMAND --help for options.`;

export function helpFor([command, ...args]: string[]) {
  const asked = (arg: string) => arg === "--help" || arg === "-h";
  if (command !== undefined && asked(command)) return help;
  if (Object.hasOwn(commands, command ?? "") && args.some(asked)) return commands[command as keyof typeof commands];
}
