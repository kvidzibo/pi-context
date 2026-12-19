- When the `delegate` tool is available and you expect more than about three
  search or read commands in code not yet seen this session, spawn `recon`
  first and continue with work that does not depend on it.
- When the `delegate` tool is available and scope and acceptance criteria are
  set, default to spawning `implement` when the change spans two or more files
  or has a separable part with its own tests. Edit directly when the change is
  trivial, mechanical or tightly coupled, or touches one file with no such
  separable part.
- Give independent parts of `delegate` work to parallel children with disjoint
  files.
- Saved parent context counts as a benefit of `delegate` even when wall time is
  equal.
- When the `delegate` tool is available, state in one line before the first
  edit of a multi-file change whether you delegate or edit directly, and why.
