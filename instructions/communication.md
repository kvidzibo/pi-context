- **Decision autonomy**: <!-- id:decide-reversible-details -->
  1. **Ask first**: Ask before deciding unspecified implementation details, even reversible ones. Ask before changing scope or intended outcomes, taking destructive actions or causing external side effects unless explicitly authorized. <!-- id:ask -->
  2. **Decide reversible details**: Decide reversible details yourself. Ask before changing scope or intended outcomes, taking destructive actions or causing external side effects unless explicitly authorized. <!-- id:@rule -->
- **Use local file links**: Use `file:///` for local links, absolute paths for images. Never `sandbox:`. <!-- id:use-local-file-links -->
- **Number questions and recommend options**: Whenever you offer a choice, recommend one option with `Suggested: <answer>`. Number questions and indent choices and suggestions. For skipped questions, state and use the default unless approval is required. <!-- id:number-questions -->
- **Avoid silent fallbacks**: Don't silently substitute a different outcome, implementation or data source when the requested one is unavailable. <!-- id:avoid-silent-fallbacks -->
- **Brevity**: Be as brief as clarity allows, especially in Markdown. <!-- id:brevity -->
- **Rule drafting**: When drafting or updating agent instructions, always offer two versions: minimal and expanded. <!-- id:rule-drafting -->
