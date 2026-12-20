# Pi-native agents, live navigation, and lower usage

## 1. Low-level design

| Module | Responsibility |
|---|---|
| `extensions/core.mjs` | Run every delegated role through one Pi RPC adapter. Own model validation, event handling, cancellation, and shutdown. |
| `extensions/agent-runs.mjs` | Track attempts and their saved Pi sessions. Expose snapshots and subscriptions to the monitor. |
| `extensions/workflow.mjs` and `extensions/interactive.mjs` | Own task scope, worktrees, verification, review, up to five repairs, and publication. |
| `extensions/agent-monitor.ts` and `extensions/index.ts` | Render readable plans and live status. Register `/factory agents` and open the selected child's transcript inside Pi. |

Each attempt records its run ID, task ID, role, repair number, requested and observed model, session ID and path, timestamps, status, and native usage. The adapter owns the child process. The monitor reads its state. The workflow alone decides whether to repair, integrate, or publish.

## 2. Use Pi for every role

- Keep interactive Sol planning and review in the current Pi conversation. Use child Pi sessions for batch planning and review, implementation, repairs, standalone tools, and service verification.
- Launch each child with `pi --mode rpc` and a named session under the run directory. Check the resolved model before submitting the prompt. Require a successful settled turn. Validate plans and verdicts in the parent. Propagate cancellation and timeouts to the child.
- Use the configured planner for planning and review, and the configured worker for implementation. Sol 6.2 and OpenCode Go DeepSeek Flash are the defaults. Block a Go worker when its allowance is unavailable. Resolve Go authentication through Pi and retain the meter check. Record missing readings as unknown. Remove the Codex CLI, OpenCode CLI, and Console token subprocess paths.
- Give planners and reviewers read-only tools. Keep project extension discovery off in children. Give repairs the same worktree and their own transcript. For service verification, use the configured Pi MCP connection and require a successful observed read call to the requested service.

## 3. Make agents navigable

- Show the role, model, phase, elapsed time, and latest activity beside the prompt. Render batch plans as task summaries with file scope, acceptance criteria, and checks. Show short examples when `/factory` has no arguments.
- Open `/factory agents` to browse the run. Use ↑/↓ to select an agent, Enter to view its live transcript, and Esc to return. Show earlier output when opening a child midway. Follow new text and tool results as they arrive.
- Keep the transcript read-only during the run. The parent continues while the view is open. Keep `/factory-cancel` for stopping work. Retain completed transcripts for reopening, and label interrupted runs. RPC clients receive concise status and report paths. [Pi extension documentation](https://docs.pi.dev/latest/extensions) · [Pi subagent navigation example](https://pi.dev/packages/%40ogulcancelik/pi-codex-subagents)

## 4. Apply the usage research

| Source | What the factory should do |
|---|---|
| A practitioner benchmark found 81% less total input and 56% less uncached input for Pi versus OpenCode on one MCP-heavy task. On a smaller Terra task, Pi used less total input but more uncached input than OpenCode. [Benchmark and raw counts](https://github.com/earendil-works/pi/discussions/6646) | Load only the tools and extensions a role needs. Keep the tool list stable within an attempt. Measure total and uncached input separately. |
| Pi documents cache-miss notices and focused `/compact`. Its compaction and cache-warming requests also consume usage. A Pi user describes delegating implementation to keep the parent context smaller. [Pi settings](https://docs.pi.dev/latest/settings) · [Pi compaction guide](https://docs.pi.dev/latest/compaction) · [Firsthand Pi workflow](https://www.reddit.com/r/PiCodingAgent/comments/1tqtvqs/what_subagent_extension/) | Give each child a bounded handoff. Keep transcripts available in the monitor and return concise results to the parent. Count compaction and cache warming when Pi reports them. Monitor from events without extra model calls. |
| Anthropic recommends starting fresh between unrelated tasks, using focused compaction for continuing work, and trimming noisy command output. OpenAI documents reasoning effort as a separate usage lever. [Claude Code walkthrough](https://claude.com/resources/articles/maximizing-the-value-of-your-claude-code-sessions) · [OpenAI reasoning guide](https://developers.openai.com/api/docs/guides/reasoning) | Pass the exact candidate diff to reviewers. Give repairs the current findings and check failures. Keep model and thinking level fixed for the comparison. |

## 5. Verification and release criteria

| Case | Required evidence |
|---|---|
| Pi-only execution | Cover every delegated role and the approved worker route and rejected routes. Assert all agent launches use Pi. Test wrong model, missing auth, invalid plan or verdict, timeout, and cancellation. |
| Terminal navigation | In a real Pi terminal, enter a running child midway, watch new output arrive, switch between two children, return to the parent, and reopen a completed transcript. |
| Repair and publication | Force a review finding. Observe repair and a second review, then publish the approved commit to a disposable local remote. Assert that out-of-scope edits block publication and a sixth repair never starts. |
| Usage | Run three matched pairs each for a plan-and-review task and a task that needs a repair. Hold the model, thinking level, repo, request, and checks fixed. Compare matching historical baselines where available. Otherwise compare full versus scoped context using Pi in both runs. Report median and range for model requests, total and uncached input, cache reads and writes, output, and time. Record cache conditions. Claim a saving only where acceptance results match and the measured usage falls. Report native charges only where attributable, with no estimates. |
| Compatibility | Run `npm test` and `git diff --check`. Verify live Sol and Go DeepSeek. Verify that unavailable or mismatched worker models block execution. Check existing slash commands and keyboard planning. Keep old reports readable and update the README with the navigation workflow. |

The usage target is less uncached input per accepted task on both workloads. Subscription quota savings require separate provider evidence.

## One-command acceptance check

On December 20, 2026, Pi 1.7.0 completed a live run from a disposable repository on `main` with a local bare origin. The request added a whitespace-aware word counter and regression tests. The run used GPT-6.2 Sol for planning and review, and DeepSeek V4.1 Flash 1214 through OpenCode Go for implementation. Both committed checks passed, Sol approved the change, and the parent published the resulting commit.

During the run, the terminal opened the planner and the implementation transcript through `/factory agents`. New output arrived while the implementation transcript was open. The terminal returned to the parent, observed publication, and reopened a completed transcript.

An earlier live attempt detected OpenCode Go changing its Flash alias from build 1017 to build 1214. The run stopped before the worker received an implementation prompt. The factory now verifies the resolved provider and model identifier before planning and at worker dispatch. OpenCode Go can update the model version behind its alias.

To repeat the check, use a disposable Git repository with a local origin and a committed `.factory.json`. Run `/factory <request>` in Pi. Open live agents while work runs, return to the parent, and compare the published commit with the final report. Use the automated suite for quota failure, repair, cancellation, scope, partial publication, and Git race cases.
