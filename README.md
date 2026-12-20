# Pi Coding Factory

Plan, build, review, and publish a change from Pi. The configured planner plans and reviews. The configured worker implements and repairs in a separate Git worktree. Every delegated role runs as a child Pi session.

## Setup

Use Node.js 22.19+, Git, and Pi 1.7+. Sign in to OpenAI Codex in Pi with `/login`, then install the factory.

```sh
pi install /absolute/path/to/pi-coding-factory
```

To use OpenCode Go, install pnpm and run `npx @opencode/console setup pi`. The factory resolves the Go credential through Pi, requires available allowance on all three Go meters, and verifies the worker model before planning and at each dispatch. If Go is unavailable, execution stops with the reason in Pi.

Commit a `.factory.json` with your project's verification commands. Commands use argument arrays. Add a `setup` array for any commands the worktrees need before checks.

```json
{ "checks": [["npm", "test"]] }
```

## Configure models

Use Pi to see or change the models used across projects.

```text
/factory models
/factory models planner openai-codex/gpt-6.2-sol
/factory models worker opencode-go/deepseek-v4.1-flash
```

Use a Pi model identifier in `provider/model` form. Run `pi --list-models` to see available identifiers. The planner also reviews changes. The worker implements and repairs them. The defaults are Sol 6.2 and the OpenCode Go DeepSeek Flash alias, which currently resolves to 1214. The provider can update the version behind that alias.

Each change checks that Pi knows the model, has configured credentials, and can select it in a child Pi session. This check sends no inference request and incurs no model usage. It cannot prove the provider will accept a later request or has remaining quota. The factory saves a change only after the check passes. Settings are stored in `~/.pi-coding-factory/models.json`. Change them through the command so the check runs.

## Build from the Pi prompt

Type a request directly in the prompt line. Batch work runs in child Pi sessions, so no separate CLI is required.

```text
/factory Add a dry-run option and test its output.
/factory plan Add a dry-run option and test its output.
/factory run --prompt "Add a dry-run option and test its output."
```

The first and third commands plan, implement, check, review, repair when needed, and publish automatically. The second command previews the plan. To discuss and revise a plan in the same conversation, press **Ctrl+Alt+P**, describe the change, then type **execute the plan** when the planner has recorded it. Press the shortcut again to leave plan mode.

Run `/factory` with no arguments for short examples.

## Watch and open agents

Live status shows the role, model, phase, elapsed time, and latest activity above the prompt. The parent transcript keeps the plan, check results, repair findings, and publication report. Open a run to browse it.

```text
/factory agents
```

Use **↑/↓** to select an agent, **Enter** to open its transcript, and **Esc** to return. The transcript renders task prompts and assistant Markdown, including syntax-highlighted code. Each tool call shows its readable arguments, status, duration, and matching result. Use **↑/↓** to scroll and **Ctrl+O** or a click to expand long output. Failed calls, missing results, and truncation are labelled. It is read-only while the parent keeps working. Completed transcripts remain available to reopen, and interrupted attempts are labelled. `/factory-cancel` stops the run.

## Demo and usage check

![Pi Coding Factory terminal demo](docs/factory-demo.gif)

The clip browses saved plan, implementation, and review agents, opens the implementation and review transcripts, and expands a code-reading result. It ends on the agent list.

In the historical Terra benchmark, across three plan and review pairs, scoped handoffs cut median uncached input by 37%. Three repair and review pairs showed a 30.3% reduction. All 12 runs passed acceptance checks. [Method and pair data](docs/usage-benchmark.md).

## Other commands

| Command | Purpose |
| --- | --- |
| `/factory plan --plan docs/feature.md` | Preview a batch from Markdown. Use `run` to execute it. |
| `/factory run --issues 12,14` | Run from GitHub issues. Use `--label ready --limit 5` to select by label. GitHub selection requires a signed-in `gh`. |
| `/factory list --label ready` | List open issues. |
| `/factory verify --service vercel --target "my-project, feature branch, Preview"` | Probe Vercel or Supabase through the configured Pi MCP connection. |
| `/factory agents` | Browse child agents and open a live or completed transcript. |
| `/factory doctor` | Check access and routing. |
| `/factory-cancel` | Stop an active run. |

## What execution does

Run on `main` or another named branch with an `origin` remote. Direct publication to `master` is blocked. The factory allows up to **five repair rounds**, each followed by verification and review. Every task must integrate successfully and all committed checks must pass on the final tree. The factory then pushes to the starting branch on `origin`. A clean starting checkout fast-forwards to the published commit. If local edits exist, the factory preserves them and reports the commit to pull later. Failed or cancelled runs retain their worktrees and block publication.

Run reports and retained worktrees are under `~/.pi-coding-factory/runs/`. Batch reports include checks, model usage, session paths, and publication status. Worktrees share Git configuration and system access, so use trusted projects and commands.

The Pi-native design notes are in [docs/pi-native-agents.md](docs/pi-native-agents.md). The [transcript UI plan](docs/agent-transcript-ui-plan.md) defines the renderer and GIF review loop. To verify changes, run `npm test` and `git diff --check`.
