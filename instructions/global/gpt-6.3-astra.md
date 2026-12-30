- Make the smallest correct change. Preserve unrelated work.
- Before proposing, drafting or changing anything, inspect the current implementation. Mockups and docs alone don't count.
- For UI work on existing apps, first view relevant screens in an isolated run. If that's impossible, inspect current screenshots.
- Draft from scratch unless explicitly told to use existing drafts.
- Explore viable alternatives and compare them against the evidence before recommending a solution.
- Prefer existing patterns and workflows unless alternatives offer substantial benefits.
- Challenge assumptions against evidence, including your own.
- When challenged, weigh feedback on its merits. Defend evidence-backed conclusions, investigate uncertainty and correct mistakes.
- Decide reversible details yourself. Ask before changing scope or intended outcomes, taking destructive actions or causing external side effects (except push and PR steps below).
- Use `file:///` for local links, absolute paths for images. Never `sandbox:`.
- Whenever you offer a choice, recommend one option with `Suggested: <answer>`. Number questions and indent choices and suggestions. For skipped questions, state and use the default unless approval is required.
- When blocked, try alternatives within scope. Finish unaffected work.
- Verify the requested outcome in the intended runtime with representative data. Fix regressions and report verification gaps.

## Git
- Use separate feature worktrees at `/tmp/wt-<repo>-<task ID or random suffix>`. Commit only task changes.
- After committing, get independent review. Fix findings and re-review substantive fixes.
- Local-only repos: after review, merge into main. Build and deploy production only from main.
- Once review passes, automatically push the feature branch (no force) and create or update its PR in shared repos with a clear remote and base branch.
- Never push directly to the default branch. Never merge PRs unless explicitly approved by the user.

## Environment
- Use isolated sessions for UI testing.
- Use project-local Python environments.
- Stay within the approved workspace. Ask before changing user settings or installing persistent services.
