APPROVED

No blockers found. The fix correctly:
- Treats `**RESOLVED**`/`**NOT RESOLVED**` (and PT forms) as verdict items, with `NOT RESOLVED`/`NÃO RESOLVIDO` emitted as `blocker` findings and `RESOLVED`/`RESOLVIDO` excluded (`src/rounds.ts` resolution branch, verified against the EN/PT test cases).
- Parses `**[blocker] file:line** — ...` via the new anchored `^\s*(\*\*\[(?:blocker|...)\].*\*\*.*)$` alternative, falling through to the existing `[tag]` fallback for severity/file extraction — matches the fixture's `src/commands/setup.ts` blocker.
- Extends `APPROVED` with `no new (?:findings|blockers?(?:\s+or\s+suggestions?)?)`, covering "No new blocker or suggestion found" and "no new findings" without loosening other approval forms.
- Plain prose ("the blocker from round 1 is resolved", "NOT RESOLVED anywhere in prose") still produces no finding, since the resolution/tag checks only fire on list items or bracket/bold-tag lines (`^\s*(?:[-*+]|\d+[.)])` or the bracket anchors) — matches the added tests.
- `hasVerdict` is `parseFindings(...).length > 0 || APPROVED.test(text)`, so wherever a finding exists it wins regardless of approval text elsewhere in the same answer (satisfies "findings win over approval"); callers in `agent.ts`/`stats.ts` are unchanged and consume the same two functions, so `orq rounds` and the `.done` reason stay consistent.
- Docs (`docs/commands.md` + pt-BR) and both changelogs updated under `[Unreleased]` with `(#247)`; no dependency changes; no AI attribution; no employer/tool names.

Minor non-blocking observations (not required by the acceptance criteria, not failures):
- The `NOT RESOLVED` branch's file/line extraction doesn't strip markdown links/URLs the way the main severity path does (via `LINK`/`blobPath`), so a resolution item referencing `[src/a.ts](url)` would mis-extract the file. Edge case, no test exercises it.
- The new bold-tag regex (`\*\*\[...\].*\*\*.*`) would also match a line that merely *mentions* the tag syntax in bold at line-start (e.g. `**[blocker]** is the tag format`) — unlikely in practice and not covered by the "don't widen to prose" criterion's example, but worth knowing if it ever surfaces as a false positive.