# Mr Anderson implementation plan

Keep the local Codex-session dashboard useful as session formats evolve and clarify its relationship to Loproma.

Status: proposed next work, prepared from local source inspection on 2026-10-04. Existing behavior below has not been rerun or release-verified in this planning pass. Update this file as work lands; check an item only after recording its acceptance evidence.

## Current evidence

The session dashboard MVP document describes session discovery, live tailing, normalized events, and passive annotations. Parser, server, analysis, and test modules exist. Loproma now uses related approaches for cross-project progress.

## Pending implementation

- [ ] Replay sanitized current and legacy Codex fixtures through the parser and document unsupported record types, truncation, rotation, and resumed-session behavior.
- [ ] Verify that delivery summaries distinguish agent claims, observed edits, successful checks, failed checks, and absent evidence.
- [ ] Test live-tail reconnect and partial JSONL lines without double-counting events or losing the selected session.
- [ ] Choose which detailed session workflows remain in this dashboard and which are consumed by Loproma; document a small read-only boundary before sharing code.

## Acceptance

Parser fixtures produce stable event IDs and evidence references. Reconnection does not duplicate events, and no summary claims verification without a recorded result.

## Scope and decisions

Raw logs stay local. This plan does not merge the two applications or turn session observations into authority to modify another project.

## Sources

- [README.md](<README.md>)
- [docs/session-dashboard-mvp.md](<docs/session-dashboard-mvp.md>)
- [src/parser](<src/parser>)
- [test](<test>)
- [package.json](<package.json>)
