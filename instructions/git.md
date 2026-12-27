- **Feature worktrees**: <!-- id:separate-feature-worktrees -->
  1. **Always**: Use separate feature worktrees under `/tmp`. <!-- id:@rule -->
  2. **Non-trivial changes**: Use separate feature worktrees under `/tmp` for non-trivial changes only. <!-- id:non-trivial -->
- **Independent review**: <!-- id:independent-review -->
  1. **Before commit**: Get independent review of changes before committing. <!-- id:before-commit -->
  2. **Review loop**: Review loop: Run pi-review on committed changes, fix blocking findings, verify and commit fixes. Repeat only if required. Stop if blocked. <!-- id:@rule -->
  3. **Before push**: Get independent review of outgoing commits before pushing. <!-- id:before-push -->
- **Local merge**: <!-- id:automatic-local-merge -->
  1. **Explicit approval**: Local-only repos: After review loop and explicit user approval, merge into main. <!-- id:approval -->
  2. **Automatic after review**: Local-only repos: After review loop, merge into main. <!-- id:@rule confirm -->
- **Push and PR**: <!-- id:automatic-push-and-pr -->
  1. **Explicit approval**: Shared repos: After review loop and explicit user approval, push (no force) and create or update the PR. <!-- id:approval -->
  2. **Automatic after review**: Shared repos: After review loop, push (no force) and create or update the PR. <!-- id:@rule confirm -->
- **Local drafts**: Keep drafts, previews, mockups and prototypes local. <!-- id:local-drafts -->
- **Protect the default branch**: Never push directly to the default branch. <!-- id:no-direct-push -->
- **Merge PRs**: <!-- id:merge-prs -->
  1. **Never**: Never merge PRs. <!-- id:never -->
  2. **Explicit approval**: Never merge PRs unless explicitly approved by the user. <!-- id:approval -->
  3. **Automatic after review and CI**: Automatically merge only the task's intended PR after verifying the target branch and task requirements. Require passing independent review and all required CI checks on the current head. Pin the merge to that head. Never bypass protections. <!-- id:automatic confirm -->
- **PR monitoring**: Don't monitor PRs or CI unless requested. <!-- id:no-pr-polling -->
- **Versioning**: <!-- id:versioning -->
  1. **Suggest bump**: If needed, suggest the next version per repo conventions or SemVer. Don't apply it. <!-- id:suggest -->
  2. **Ask before bumping**: Get approval before needed version bumps. Follow repo conventions or SemVer. <!-- id:approval -->
  3. **Automatic when needed**: Bump versions when needed, following repo conventions or SemVer. <!-- id:@rule confirm -->
- **Commit task changes only**: Commit only task changes. <!-- id:commit-task-changes-only -->
