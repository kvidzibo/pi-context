# Codemode limit eval

Compares Codemode output limits on the same tasks. Only the limit changes. Run
it before changing the bundled default, not in CI: `live` uses real model quota.

| Case | Task | Check |
|---|---|---|
| `history` | Fix failing tests across two large files | Historical tests |
| `sections` | Fix a failing test in the startup parser | Historical tests |
| `presets` | Fix failing tests in preset saving | Historical tests |
| `trace` | Trace a request through several files | Exact functions, files and entry type |
| `review` | Review a large refactor of one file | Exactly the three functions with a planted regression |
| `incidents` | Read about 7,000 tokens of notes | Exact IDs |

Projects come from this public repository's history, without later commits. The
incident notes are generated.

## Run

Needs Linux, `bwrap`, `npm ci`, full Git history, Pi installed under
`~/.pi/agent/install` and, for `live`, a signed-in Codex account. `--model opus`
needs `pi-claude-bridge` and a signed-in Claude account instead.

```sh
node eval/run.ts fixtures                      # offline: check the cases
node eval/run.ts dry                           # offline: check limits and resuming with real Pi
node eval/run.ts live --out /tmp/eval-NAME     # 54 sessions, then scores
node eval/run.ts score --out /tmp/eval-NAME    # offline: score again
```

| Option | Default |
|---|---|
| `--model` | `astra`: GPT-6.3 Astra, medium. Or `opus`: Claude Opus 5.6, low, with tools only available from scripts |
| `--limits` | `3000,5000,10000` |
| `--cases`, `--reps` | All six, 3 |
| `--ref` | `HEAD`: commit to take the extension from |
| `--cap` | 12 (USD). No new group starts once reached. Running sessions can exceed it |

An interrupted run resumes with the same command, unless Pi, the eval, the
model or the limits changed. A provider error stops the run and that session is run again.
Only groups with a session for every limit are scored.
 Sessions run in a sandbox with
a copy of the project and a temporary home, but they can use the network and
read the mounted sign-in file. Keep `--out` private: it holds full transcripts.
Every session uses Bundled · Minimal with Codemode on; rules that need approval,
such as pushing, stay off.

## Read the results

1. **correct** comes first. A limit with fewer correct sessions than 3,000 loses.
   Changing the tests, or anything in a read-only task, counts as wrong.
2. Then **tokens**: input, cached input and output over all requests. Then
   **turns** and **rereads**.
3. Treat differences under 10%, or that come from one case, as no difference.

- **cut**: Codemode results that were truncated. If this is near zero at 3,000,
  the run says nothing about the limit.
- **rereads**: cut results followed within two requests by a call that names the
  same file or the saved full output. An estimate: some are normal follow-ups.

Three runs per case only show large effects.
