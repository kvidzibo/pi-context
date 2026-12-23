- **Feature worktrees**: <!-- id:separate-feature-worktrees -->
  1. **Always**: Use separate feature worktrees under `/tmp`. Commit only task changes. <!-- id:@rule -->
  2. **Non-trivial changes**: Use separate feature worktrees under `/tmp` for non-trivial changes only. Commit only task changes. <!-- id:non-trivial -->
- **Independent review**: <!-- id:independent-review -->
  1. **Before commit**: Before committing, get independent review of the proposed changes. <!-- id:before-commit -->
  2. **After commit**: After committing, get independent review. <!-- id:@rule -->
  3. **Before push**: Before pushing, get independent review of the commits to be pushed. <!-- id:before-push -->
- **Local merge**: <!-- id:automatic-local-merge -->
  1. **Explicit approval**: In local-only repositories, merge into main only after review and explicit user approval. Build and deploy production only from main. <!-- id:approval -->
  2. **Automatic after review**: In local-only repositories, after review, merge into main. Build and deploy production only from main. <!-- id:@rule confirm -->
- **Push and PR**: <!-- id:automatic-push-and-pr -->
  1. **Explicit approval**: In shared repos with a clear remote and base branch, push the feature branch (no force) and create or update its PR only after review passes and the user explicitly approves. <!-- id:approval -->
  2. **Automatic after review**: Once review passes, automatically push the feature branch (no force) and create or update its PR in shared repos with a clear remote and base branch. <!-- id:@rule confirm -->
- **Protect the default branch**: Never push directly to the default branch. <!-- id:no-direct-push -->
- **Merge PRs**: <!-- id:merge-prs -->
  1. **Never**: Never merge PRs. <!-- id:never -->
  2. **Explicit approval**: Never merge PRs unless explicitly approved by the user. <!-- id:approval -->
- **PR monitoring**: Don't watch or poll PRs or CI checks unless explicitly requested. <!-- id:no-pr-polling -->
- **Versioning**: <!-- id:versioning -->
  1. **Suggest bump**: When a version bump is needed, suggest the next version following repo conventions or SemVer. Don't change it. <!-- id:suggest -->
  2. **Ask before bumping**: When a version bump is needed, ask for approval before applying it. Follow repo conventions or SemVer. <!-- id:approval -->
  3. **Automatic when needed**: Bump versions when needed, following repo conventions or SemVer. <!-- id:@rule confirm -->
