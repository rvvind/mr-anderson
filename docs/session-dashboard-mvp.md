# Session Dashboard MVP

## Product Shape

Default UI direction: minimal, terminal-like, dark mode.

### Left Rail: Session Stack
- Live list of local Codex sessions discovered from `~/.codex/sessions/<year>/**/rollout-*.jsonl`.
- Mode switch for `live tail` versus `snapshot` analysis.
- Manual JSONL path input for opening any existing session log on disk.
- Active session pinned first, then recent sessions sorted by last event time.
- Each row shows cwd/repo, a human-readable session summary paragraph, current task status, user-turn count, agent retry-loop count, and token total.

### Center: Session Tape
- Append-only timeline grouped by turn.
- In live mode, the selected session is refreshed continuously.
- In snapshot mode, an existing JSONL file is parsed once on demand.
- Above the timeline, a lane-based architecture map groups files into UI, Service/API, Analysis Core, Storage/State, and Tooling/QA, with files sorted by inferred semantic role from their contents.
- Changed files are highlighted in their owning lanes; clicking a file requests a generated explanation plus evidence snippets derived from diffs, snippets, imports, dependents, route references, and related tests.
- Rows for user prompts, assistant messages, tool calls, command outputs, file changes, test executions, and passive annotations.
- Clicking a row reveals raw JSONL evidence and normalized fields side by side.

### Right Panel: Delivery/Efficiency/Cost/Security
- Session Summary: one paragraph describing what the session was about in plain language, derived from the first meaningful user request plus edit/validation evidence.
- Delivery: files changed, commands/tests run, task completion state, and evidence-backed validation gaps.
- Efficiency: user turns, agent retry loops, repeated failed commands, and wall-clock span.
- Cost: cumulative token totals and per-turn deltas split into input/cached/output/reasoning tokens.
- Security: passive warnings for sensitive file edits without nearby validation commands.

## Normalized Event Schema

Every JSONL line is normalized into one of these app-level events:

```ts
type SessionEvent =
  | SessionStartedEvent
  | TurnStartedEvent
  | UserMessageEvent
  | AssistantMessageEvent
  | ReasoningEvent
  | ToolCallEvent
  | ToolResultEvent
  | CommandExecutionEvent
  | FileChangeEvent
  | TokenUsageEvent
  | AnnotationEvent
  | TaskCompletedEvent;
```

### Derived Session Metrics
- `userIterations`: count of `user_message` events after session start.
- `agentRetryLoops`: repeated command failures and repeated patch/edit attempts within the same turn.
- `wallClockSeconds`: last event timestamp minus session start timestamp.
- `tokenTotals`: latest cumulative token sample and per-event deltas.
- `changedFiles`: union of paths extracted from `apply_patch` payloads and shell/git evidence.
- `validationCommands`: commands matching test/build/lint/security patterns.

### Passive Annotation Rules
- `missing_validation_after_edit`: files changed, no validation command observed afterward.
- `repeated_command_failure`: same command fails repeatedly in one turn.
- `token_spike`: one token sample delta crosses a configurable threshold.
- `security_sensitive_without_validation`: auth/config/secret-adjacent files changed without a validation signal.
- `long_idle_gap`: elapsed gap between events exceeds a threshold.

## Local-Only Aggregation Model

Raw prompts, logs, and command output stay on the developer machine.

Generated session insights and file explanations use deterministic local summaries
unless `OPENAI_API_KEY` is configured. When configured, the app sends compact
evidence digests to the OpenAI Responses API over HTTPS; it does not invoke the
local Codex CLI binary or install the Codex SDK package.

A separate redacted export can contain only:
- session id hash, repo name, timestamps, turn count, retry-loop count
- token totals and deltas
- validation coverage booleans/counts
- annotation counts by rule id and severity
- changed file extensions or top-level directories, not full content
