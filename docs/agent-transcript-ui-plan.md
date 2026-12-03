# Plan: readable child-agent transcripts

## Goal

When a user opens an agent, show its messages and tool trace with Pi’s normal terminal formatting. Render Markdown and code as messages. Render each tool call beside its arguments, status, duration, and result. Keep the view live, read-only, and easy to leave.

The current viewer turns session messages into plain strings. It drops user prompts, tool arguments, call/result links, and tool state. It then prints code and output without the stock message and tool components.

## 1. Low-level design skeleton

Implement the data path first. Then add the stock renderer, preserve navigation, and verify the full terminal flow.

```text
extensions/
  agent-view.mjs          Normalize saved Pi messages into ordered trace entries
  agent-runs.mjs          Own live trace state and restore completed sessions
  agent-transcript.ts     Render message and tool entries with Pi components
  agent-monitor.ts        Keep the agent list and open the transcript view
  index.ts                Pass Pi tool renderers into the monitor
tests/
  agents.test.mjs         Cover normalization, ordering, and state transitions
  agent-transcript.test.mjs Cover transcript display data and bounds
docs/
  factory-demo.gif        Replace the current plain-text transcript demo
```

### `extensions/agent-view.mjs`

This module owns pure transcript conversion helpers. It does not own files, TUI state, or child processes.

- Add `messageEntries(row)` to convert one Pi session row into ordered display entries.
- Add `sessionTrace(rows)` to rebuild a completed agent transcript from Pi JSONL.
- Add `mergeToolResult(entries, result)` to attach a result by `toolCallId`.
- Preserve each assistant text block and tool call in its original order.
- Preserve user prompts. Ignore system messages and internal thinking blocks.
- Keep malformed rows skippable. Mark a transcript as truncated when byte or entry limits apply.

`AgentRuns.restore()` calls `sessionTrace()`. `AgentRuns.event()` uses the same entry shapes for live updates.

### `extensions/agent-runs.mjs`

`AgentRuns` remains the owner of attempt metadata and live trace state. The child Pi session JSONL remains the durable source after completion.

- Add an in-memory `trace` array and a per-attempt message sequence.
- Handle `message_start`, `message_update`, and `message_end` to show streamed assistant text.
- Create pending tool entries from assistant `toolCall` blocks. Key them by Pi `toolCallId`.
- Handle `tool_execution_start`, `tool_execution_update`, and `tool_execution_end` on the matching entry.
- Store partial output, `isError`, and `durationMs` when Pi reports them.
- On child exit, replace live entries with `sessionTrace()` output. This removes duplicates and restores the final result.
- Keep the trace out of `agent-*.json`. Save only the current attempt metadata and session path.
- Copy trace entries in `snapshot()`. The monitor must not mutate run state.

Do not change model routing, worker tools, publication, or cancellation. Opening the viewer must not start a Pi child or call a tool.

### `extensions/agent-transcript.ts` — new

`AgentTranscriptView` owns only display state. It receives an immutable attempt snapshot, the Pi TUI, keybindings, and tool definitions.

- Render assistant text with `AssistantMessageComponent`.
- Render task prompts with `UserMessageComponent`.
- Render each tool call with `ToolExecutionComponent`.
- Import these components from the public root of `@earendil-works/pi-coding-agent`.
- Use `pi.getAllTools()` definitions for matching tool renderers. Use the component’s readable fallback for unknown tools.
- Pass the attempt’s `cwd` to tool renderers. A worker’s `cwd` is its worktree.
- Never call a tool’s `execute` function. Components receive saved arguments and results only.
- Show a short result preview by default. Let the user expand a selected tool result with the Pi tool expansion keybinding or a mouse click.
- Show failed results in the stock error style. Show a clear marker when a result is missing or truncated.
- Use Pi’s scrolling component or an equivalent bounded viewport. Keep the timeline readable at narrow terminal widths.
- Show role, task, model, status, and duration in the header. Keep `Esc` available to return to the agent list.

Pi 1.7.0 exports `AssistantMessageComponent`, `UserMessageComponent`, and `ToolExecutionComponent` from the package root. Pi TUI’s `Markdown` component also supports code highlighting. Use public exports. Do not import deep implementation paths or add runtime dependencies.

### `extensions/agent-monitor.ts`

This module owns list selection and opens `AgentTranscriptView` for the selected attempt.

- Keep `/factory agents`, arrow-key selection, and `Enter` to open an agent.
- Keep `Esc` to return from the transcript, then close the list.
- Subscribe to `AgentRuns` while the transcript is open. Update the visible trace when the selected agent changes.
- Follow the end only when the user is already at the end. Preserve scroll position while the user reads older entries.
- Dispose subscriptions and component state when the view closes.

### `extensions/index.ts`

Pass `pi.getAllTools()` to `showAgents()`. The viewer uses only the tools’ render definitions. Existing factory routes and permissions stay the same.

### Tests and demo

Update `tests/agents.test.mjs` for the trace parser and live state. Add `tests/agent-transcript.test.mjs` for display ordering, bounds, and expansion state. Do not make unit tests import Pi’s global packages. Verify those components in the real Pi TUI recording.

Replace `docs/factory-demo.gif` after visual review. Keep the usage benchmark text and pair data. Show the transcript improvement in the GIF.

## 2. Data model and state

| Record | Fields | Owner and lifetime |
|---|---|---|
| `Attempt` | Existing IDs, role, task, repair, model, status, timestamps, usage, `sessionFile`; add transient `trace` and message sequence | `AgentRuns`; live until completion, then rebuilt from the Pi session file |
| Message entry | Stable Pi row ID when restored; local sequence when live; timestamp; `user` or `assistant`; visible text blocks | `AgentRuns`; ordered within one attempt |
| Tool entry | `toolCallId`, name, arguments, optional parent call ID, state, result content, error flag, duration | `AgentRuns`; one entry per tool call |
| View state | Selected attempt, scroll offset, follow-end flag, selected tool, expanded tool IDs | `AgentTranscriptView`; discarded when the view closes |

Use these tool states: `pending → running → succeeded` or `failed`. If the child stops before a result arrives, show `interrupted`. Pair calls and results by `toolCallId`, not by tool name or timing.

The Pi session file is the durable transcript. Keep it as the source of truth for completed agents. Keep live event state in memory. Rebuild after the child closes so streamed events and saved rows cannot appear twice.

Retain the current 256 KiB session-read cap and 300-entry cap. Preserve the existing per-message and tool-output limits. Show a truncation marker instead of silently cutting content. Drop a partial first JSONL row when reading a truncated file.

```mermaid
flowchart LR
  A[Pi RPC events] --> C[Attempt trace]
  B[Saved Pi JSONL] --> D[Session trace parser]
  D --> C
  C --> E[Agent transcript view]
  E --> F[Pi message and tool components]
```

## 3. User flow

1. The user runs `/factory agents`.
2. The user selects a plan, implementation, repair, review, or verification agent.
3. The transcript opens at the newest entry.
4. User prompts and assistant text render as Markdown. Code blocks use Pi syntax highlighting.
5. Each tool call shows its readable summary and result in order. The user can expand long output.
6. Arrow keys scroll. The Pi tool expansion binding toggles the selected tool. `Esc` returns to the list.
7. While the child runs, new text and tool events update the same entries. The list remains available after the user returns.

## 4. Verification map

| Behavior or invariant | Automated check | Terminal check |
|---|---|---|
| A saved user prompt, assistant message, and tool call keep their order | Parse a representative JSONL fixture with Markdown, multiple calls, and results | Open the completed fixture and compare the displayed sequence with its session rows |
| Tool calls show arguments and results together | Pair by `toolCallId`; assert the parser preserves arguments, result, error, and duration | Show `read`, `edit`, and `bash` cards with readable arguments, code, diff, output, and status |
| Live and restored views agree | Stream start, update, end, and settled events; then restore the final JSONL and assert one entry per message and call | Open a running fixture, watch its trace change, return, and reopen the completed transcript |
| Failures remain visible | Test failed results, unknown tools, missing results, interrupted attempts, and malformed rows | Show one failed tool card and one interrupted tool with a clear status |
| Large content stays bounded | Test 256 KiB input, more than 300 entries, long code lines, and a partial final row | Inspect long output at 80 and 120 columns; confirm no clipped status or hidden truncation |
| Browsing stays read-only | Assert opening or rendering calls no agent, tool executor, or provider | Browse a seeded fixture with no model request; parent controls remain usable |
| Navigation remains stable | Test selection bounds, scroll bounds, follow-end, subscription disposal, and switching attempts | Move between two agents, scroll, expand output, return, and reopen |

Run `npm test` and `git diff --check`. Keep the worktree and routing tests green.

## 5. GIF review loop and completion criteria

Use the real Pi TUI and the extension. Seed an isolated run directory with sanitized Pi session JSONL fixtures. Include one user task, Markdown assistant text, a code-reading call, an edit result, a command result, and one failure. Do not call a provider during visual checks.

1. Record the first terminal GIF and inspect the agent list and each transcript state.
2. Check the GIF at 80 and 120 columns. Write down any raw JSON, unclear tool labels, flat code, clipping, weak contrast, or confusing navigation.
3. Fix those specific issues. Record a second GIF from the same fixture and settings.
4. Inspect the second GIF against the same checklist. Repeat the review and recording loop until every criterion passes.
5. Commit only the final GIF as `docs/factory-demo.gif`. Update the README to describe the richer trace.

The work is complete when the final GIF shows readable Markdown, highlighted code, recognizable tool summaries, paired results, clear success and failure states, and working navigation. No tool call appears as raw JSON. Unit tests cover the trace data. A real Pi TUI run covers the stock component rendering. The parent remains usable while the transcript is open.
