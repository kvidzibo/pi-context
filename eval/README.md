# Codemode limit eval

Compares Codemode output limits on the same tasks. Only the limit changes. Run
it before changing the bundled default, not in CI: `live` uses real model quota.

| Case | Task | Check |
|---|---|---|
| `history` | Fix failing tests across two large files | Historical tests |
| `sections` | Fix a failing test in the startup parser | Historical tests |
| `presets` | Fix failing tests in preset saving | Historical tests |
| `trace` | Trace a request through several files | Functions, files and entry type named |
| `review` | Review a large refactor of one file | All three planted regressions named |
| `incidents` | Read about 7,000 tokens of notes | Exact IDs |

Projects come from this public repository's history, without later commits. The
incident notes are generated.

## Run

Needs Linux, `bwrap`, `npm ci`, full Git history, Pi installed under
`~/.pi/agent/install` and, for `live`, a signed-in Codex account.

```sh
node eval/run.ts fixtures                      # offline: check the cases
node eval/run.ts dry                           # offline: check that each limit takes effect
node eval/run.ts live --out /tmp/eval-NAME     # 54 Astra sessions, then scores
node eval/run.ts score --out /tmp/eval-NAME    # offline: score again
```

| Option | Default |
|---|---|
| `--limits` | `3000,5000,10000` |
| `--cases`, `--reps` | All six, 3 |
| `--ref` | `HEAD`: commit to take the extension from |
| `--cap` | 12 (USD). No new group starts once reached. Running sessions can exceed it |

An interrupted run resumes with the same command. Sessions run in a sandbox with
a copy of the project and a temporary home, but they can use the network and
read the mounted sign-in file. Keep `--out` private: it holds full transcripts.
Every session uses Bundled · Minimal with Codemode on; rules that need approval,
such as pushing, stay off.

## Read the results

1. **correct** comes first. A limit with fewer correct sessions than 3,000 loses.
2. Then **tokens**: input, cached input and output over all requests. Then
   **turns** and **rereads**.
3. Treat differences under 10%, or that come from one case, as no difference.

- **cut**: Codemode results that were truncated. If this is near zero at 3,000,
  the run says nothing about the limit.
- **rereads**: cut results followed within two requests by a call that names the
  same file or the saved full output. An estimate: some are normal follow-ups.

`trace` and `review` match text. Read those answers before trusting a close
result. Three runs per case only show large effects.
