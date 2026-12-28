- **Smallest correct change**: <!-- id:smallest-correct-change -->
  1. **Full**: Make the smallest correct change. Preserve unrelated work. <!-- id:@rule -->
  2. **Short**: Make the smallest correct change. <!-- id:short -->
- **Inspect the implementation**: Inspect the current implementation before proposals, drafts or changes. Verify assumptions against actual sources <!-- id:inspect-the-implementation -->
- **Inspect the existing UI**: For existing UI, first view relevant screens in an isolated run. If impossible, inspect current screenshots. <!-- id:inspect-the-existing-ui -->
- **Draft creation**: <!-- id:draft-from-scratch -->
  1. **From scratch**: Draft from scratch unless explicitly told to use existing drafts. <!-- id:@rule -->
  2. **Reuse when appropriate**: Reuse suitable drafts; otherwise draft from scratch. <!-- id:reuse -->
- **Visual drafts**: UI drafts: standalone HTML with screenshots of the running app, never mockups. <!-- id:visual-drafts -->
- **Prefer icons**: Prefer UI icons. Reuse existing ones or match their style. <!-- id:prefer-icons -->
- **Consider generic solutions**: Consider generic solutions first. Prefer the simplest approach that avoids unnecessary coupling and special cases. <!-- id:consider-generic-solutions -->
- **Prefer existing patterns**: Prefer existing patterns and workflows unless switching offers major gains. <!-- id:prefer-existing-patterns -->
- **Remove unnecessary code**: Remove unneeded code and features, including speculative ones. <!-- id:remove-unnecessary-code -->
- **Useful logging**: Log enough to debug later: key actions, decisions with their inputs and results, and failures with causes. Never log secrets. <!-- id:useful-logging -->
- **Log location**: Put logs in `~/.local/state/<app>/`. <!-- id:log-location -->
