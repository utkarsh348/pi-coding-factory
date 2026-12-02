# Factory design

1. `extensions/core.mjs` selects the provider and runs the child process. It checks included Go capacity and uses the existing Pi Console connection. It consumes assistant completion events and keeps model output separate from process status. A timeout or cancellation terminates the child process group on Unix.
2. `extensions/workflow.mjs` resolves the issue source, validates Terra's plan, and tracks each task. It writes local summaries atomically. Each task has an explicit issue reference, file scope, acceptance criteria, dependencies, and indices into the project's check list.
3. `extensions/index.ts` registers Pi commands and standalone tools. The command owns its cancellation controller. The workflow receives the controller's signal and retains the path to each worktree.
4. `tests/` exercises the process protocol and Git workflow. The fixture uses a real local remote so the tests can detect unsafe integration and publication.

A task moves from planned to implementing, reviewing, and integrating. Terra can request up to two repair rounds. Each repair starts from the same task worktree. Failed or interrupted tasks keep their worktrees. Dependents start only after successful integration.

The run holds one separate integration checkout. Up to two workers can prepare disjoint changes concurrently. The factory stages only allowed paths and reviews a diff against the task base. The integration step applies that same diff, runs required checks, and checks the committed tree and parent. Only the integration step can publish. The starting remote commit must be an ancestor of the result, and an explicit lease guards against branch movement between start and publication.

An integration probe uses Codex Luna. An observed successful MCP call proves access to that tool. The report states separately whether the returned metadata identifies the requested target. Hosted writes require an operation and a tool that supports it.

The package uses local JSON files for run evidence. It does not store credentials or raw prompts. Worktrees isolate Git state. The caller supplies a trusted repository and trusted setup and check commands.
