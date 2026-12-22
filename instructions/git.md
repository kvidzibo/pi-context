- **Separate feature worktrees**: Use separate feature worktrees under `/tmp`. Commit only task changes. <!-- id:separate-feature-worktrees -->
- **Independent review**: After committing, get independent review. <!-- id:independent-review -->
- **Automatic local merge**: In local-only repositories, after review, merge into main. Build and deploy production only from main. <!-- id:automatic-local-merge confirm -->
- **Automatic push and PR**: Once review passes, automatically push the feature branch (no force) and create or update its PR in shared repos with a clear remote and base branch. <!-- id:automatic-push-and-pr confirm -->
- **Protect the default branch**: Never push directly to the default branch. <!-- id:no-direct-push -->
- **Merge PRs**: <!-- id:merge-prs -->
  1. **Never**: Never merge PRs. <!-- id:never -->
  2. **Explicit approval**: Never merge PRs unless explicitly approved by the user. <!-- id:approval -->
- **Versioning**: Bump versions when needed, following repo conventions or SemVer. <!-- id:versioning confirm -->
