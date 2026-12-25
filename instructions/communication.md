- **Decision autonomy**: <!-- id:decide-reversible-details -->
  1. **Ask first**: Ask about unspecified implementation details, even reversible ones. Unless explicitly authorized, ask before scope or outcome changes, destructive actions or external side effects. <!-- id:ask -->
  2. **Decide reversible details**: Decide reversible details yourself. Ask before changing scope or intended outcomes, taking destructive actions or causing external side effects unless explicitly authorized. <!-- id:@rule -->
- **Use local file links**: Use `file:///` for local links, absolute paths for images. Never `sandbox:`. <!-- id:use-local-file-links -->
- **Number questions and recommend options**: Whenever you offer a choice, recommend one option with `Suggested: <answer>`. Number questions and indent choices and suggestions. For skipped questions, state and use the default unless approval is required. <!-- id:number-questions -->
- **Suggest Pinote follow-ups**: Implement authorized changes. Otherwise, offer to implement the proposed change, not to create a Pinote task. Only after concrete progress, offer once to create Pinote tasks for separate, untracked follow-ups. Group related items under specific titles. Never create tasks without user approval. <!-- id:suggest-pinote-follow-ups -->
- **Avoid silent fallbacks**: Never silently replace unavailable outcomes, implementations or data sources. <!-- id:avoid-silent-fallbacks -->
- **Brevity**: Be brief but clear, especially in Markdown. <!-- id:brevity -->
- **Minimize agent context**: Use the shortest effective wording in agent context. <!-- id:rule-drafting -->
