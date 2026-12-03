# Pi Coding Factory

Plan, build, review, and publish a change from Pi. Terra plans and reviews. A worker implements and repairs in a separate Git worktree. Every delegated role runs as a child Pi session.

## Setup

Use Node.js 22.19+, Git, and Pi 1.7+. Sign in to OpenAI Codex in Pi with `/login`, then install the factory.

```sh
pi install /absolute/path/to/pi-coding-factory
```

To use OpenCode Go, install pnpm and run `npx @opencode/console setup pi`. The factory resolves the Go credential through Pi, uses DeepSeek when all three Go meters show available allowance, and falls back to Pi Luna when Go is unavailable.

Commit a `.factory.json` with your project's verification commands. Commands use argument arrays. Add a `setup` array for any commands the worktrees need before checks.

```json
{ "checks": [["npm", "test"]] }
```

## Plan from the Pi prompt

Type a request directly in the prompt line. Batch work runs in child Pi sessions, so no separate CLI is required.

```text
/factory Add a dry-run option and test its output.
/factory plan Add a dry-run option and test its output.
/factory run --prompt "Add a dry-run option and test its output."
```

The first two commands preview a plan as task summaries with file scope, acceptance criteria, and checks. The third plans again and executes. To discuss and revise a plan in the same conversation, press **Ctrl+Alt+P**, describe the change, then type **execute the plan** when Terra has recorded it. Press the shortcut again to leave plan mode.

Run `/factory` with no arguments for short examples.

## Watch and open agents

Live status sits above the prompt: role, model, phase, elapsed time, and the latest activity. Open a run to browse it.

```text
/factory agents
```

Use **↑/↓** to select an agent, **Enter** to open its transcript, and **Esc** to return. The transcript renders task prompts and assistant Markdown, including syntax-highlighted code. Each tool call shows its readable arguments, status, duration, and matching result. Use **↑/↓** to scroll and **Ctrl+O** or a click to expand long output. Failed calls, missing results, and truncation are labelled. It is read-only while the parent keeps working. Completed transcripts remain available to reopen, and interrupted attempts are labelled. `/factory-cancel` stops the run.

## Demo and usage check

![Pi Coding Factory terminal demo](docs/factory-demo.gif)

The clip browses saved plan, implementation, and review agents, opens the implementation and review transcripts, and expands a code-reading result. It ends on the agent list.

Across three plan and review pairs, scoped handoffs cut median uncached input by 37%. Three repair and review pairs showed a 30.3% reduction. All 12 runs passed acceptance checks. [Method and pair data](docs/usage-benchmark.md).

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

Run on a named feature branch with an `origin` remote. The factory allows up to **five repair rounds**, each followed by review. After approval and passing checks, it pushes to the original feature branch on `origin`. Your starting checkout stays intact.

Run reports and retained worktrees are under `~/.pi-coding-factory/runs/`. Batch reports include checks, model usage, session paths, and publication status. Worktrees share Git configuration and system access, so use trusted projects and commands.

The Pi-native design notes are in [docs/pi-native-agents.md](docs/pi-native-agents.md). The [transcript UI plan](docs/agent-transcript-ui-plan.md) defines the renderer and GIF review loop. To verify changes, run `npm test` and `git diff --check`.
