# Factory design

1. `extensions/core.mjs` is the one Pi RPC adapter. Every delegated role runs `pi --mode rpc` in a named session under the run directory. The adapter verifies the resolved model before prompting, requires an accepted prompt and a settled turn, captures native usage (including compaction), and terminates the child process group on cancellation or timeout. Planning and review use read-only tools; workers get the implementation tools in a retained worktree.
2. `extensions/agent-runs.mjs` records each attempt: run and task identity, role, repair number, requested and observed model, session ID and path, timestamps, status, and usage. It saves attempt records, restores transcripts, and notifies subscribers without calling a model.
3. `extensions/workflow.mjs` resolves the issue source, validates Terra's plan, and tracks each task. It writes local summaries atomically. Each task has an explicit issue reference, file scope, acceptance criteria, dependencies, and indices into the project's check list. `extensions/interactive.mjs` runs the same checks from the parent Terra conversation.
4. `extensions/agent-monitor.ts` and `extensions/index.ts` register commands and standalone tools, render plan summaries and live status, and open `/factory agents`. The transcript browser reads attempt snapshots and saved sessions; it never writes to the child.
5. `tests/` exercises the Pi RPC protocol, attempt tracking, navigation formatting, and Git workflow. The fixture uses a real local remote so the tests can detect unsafe integration and publication.

A task moves from planned to implementing, reviewing, and integrating. Terra can request up to five repair rounds. Each repair starts from the same task worktree and records its own Pi session. Failed or interrupted tasks keep their worktrees. Dependents start only after successful integration.

The run holds one separate integration checkout. Up to two workers can prepare disjoint changes concurrently. The factory stages only allowed paths and reviews a diff against the task base. The integration step applies that same diff, runs required checks, and checks the committed tree and parent. Only the integration step can publish. The starting remote commit must be an ancestor of the result, and an explicit lease guards against branch movement between start and publication.

An integration probe uses Pi Luna through the configured Pi MCP connection. An observed successful read call proves access to that tool. The report states separately whether the returned metadata identifies the requested target. Hosted writes require an operation and a tool that supports it.

Go authentication is resolved through Pi and checked against the three Go meters. Missing readings are recorded as unknown. OpenCode Go handles implementation when allowance is available; Pi Luna is the fallback. The package does not shell out to the Codex CLI, the OpenCode CLI, or a Console token command.

Run summaries store local evidence and native usage fields. Saved Pi sessions contain prompts and tool output under the private run directory. Worktrees isolate Git state. Use a trusted repository and trusted setup and check commands.
