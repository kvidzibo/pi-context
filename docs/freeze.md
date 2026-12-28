# Freeze a setup for evals and long runs

Package the Pi setup that presets use, so later changes can’t affect a run.

`pi-context package` copies the Pi setup your presets use into a new folder, so updating Pi Context, extensions, rules or settings can't change a run in progress. Linux and macOS only.

```bash
pi-context package --preset Reviewer --output ~/pins/reviewer &&
  PI_CODING_AGENT_DIR=~/pins/reviewer/agent npm run eval
```

Every Pi process that inherits `PI_CODING_AGENT_DIR` uses the copies. The command loads the packaged extensions once and fails if any doesn't load. Stdout is only that `agent` path, for use in scripts. Make a new package to pick up changes, and delete the folder when you're done.

| Option | Use |
| --- | --- |
| `--preset NAME` | A saved preset or `Default`. Repeat it for each preset the run uses. `Default` includes every enabled extension and saved preset |
| `--output DIR` | A new folder, outside Pi's settings, the extensions being copied and any folder with `node_modules` |
| `--include FILE` | Also copy this file or folder from Pi's settings directory. Repeatable |

| Part | In the package |
| --- | --- |
| Extensions | Pi Context and the user extensions each preset allows, with installed dependencies. Git checkouts include uncommitted files, but not ignored ones, except whole build folders the entry points use |
| Instructions | Presets, rule files, global `AGENTS.md` and its replacements, skills, prompts and themes |
| Settings | Pi's own, plus files other than databases and logs in Pi's settings directory that the extensions' code names, such as `review.json`. The command lists what it copied and skipped |
| Logins | Linked to the originals, so token refreshes reach your live setup. MCP logins have a limit, described below |
| `pi-context-package.json` | Pi version, presets, warnings, and the version, commit, uncommitted state and SHA-256 of each source |

Paths to copied files are updated in settings and instructions, so their text can differ slightly from your live setup.

- **Not frozen:** project files, sessions already running, anything in `~/.agents/skills`, and files an extension's code reaches by a fixed path. The command warns about the fixed paths it finds in settings, instructions and extension entry points, and about files it may have missed.
- **MCP logins can be lost if two setups refresh them at once.** Pi locks token refreshes per settings directory, so a packaged run and your live Pi, or two packages, can send the same refresh token. Some servers then revoke the login and you must sign in again. Avoid using the same MCP server with OAuth sign-in in both at the same time. Provider logins in `auth.json` aren't affected.
- **Pi isn't copied.** If its version changes, Pi Context stops Pi at startup. Make a new package.
- **Launching a preset that isn't in the package fails**, because its extensions may be missing. That includes `Default`, unless it assigns a packaged preset to the model, and exports of bundled templates. A plain `pi` session still starts, with only the packaged extensions.
- **Use `DIR/bin/pi-context`** for `launch` and `export`. It always uses this package. The `pi-context` on PATH is still the live version.
- **Keep packages private.** They contain settings that may hold API keys, and work only on this machine at this path.
